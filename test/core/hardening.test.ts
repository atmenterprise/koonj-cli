import { describe, expect, it, afterEach } from 'vitest';
import { dockerHostPath, deriveEnv } from '../../src/core/config/derive.js';
import { KoonjConfigSchema } from '../../src/core/config/schema.js';
import { diagnose, diagnoseServiceLogs, failedContainers } from '../../src/core/diagnose.js';
import { Compose, ComposeError } from '../../src/core/docker/compose.js';
import { KoonjError } from '../../src/core/errors.js';
import type { RunResult, Runner } from '../../src/core/exec.js';
import { explainStartFailure, relevantLogLines } from '../../src/core/ops/install.js';
import { defaultMountPoint, javaMajor, mountCommand } from '../../src/core/ops/mount.js';
import { clearSecrets, isSensitiveKey, MASK, redact, registerEnvSecrets, registerSecret } from '../../src/core/redact.js';
import { logLineFor, tasksStateReducer, type Tasks } from '../../src/ui/components.js';
import type { TaskEvent } from '../../src/core/tasks.js';

describe('diagnose', () => {
  // Real messages from Docker Engine / Docker Desktop / Compose.
  it.each([
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'Docker is not running.'],
    [
      'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/version": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',
      'Docker is not running.',
    ],
    [
      'Error response from daemon: toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading',
      'Docker Hub refused the download: the pull rate limit was reached.',
    ],
    [
      'Error response from daemon: manifest for appsthatmatter/koonj-server:9.9.9 not found: manifest unknown: manifest unknown',
      'The image appsthatmatter/koonj-server:9.9.9 is not published.',
    ],
    [
      'Image appsthatmatter/koonj-server:0.1.1 Error failed to resolve reference "docker.io/appsthatmatter/koonj-server:0.1.1": docker.io/appsthatmatter/koonj-server:0.1.1: not found',
      'The image appsthatmatter/koonj-server:0.1.1 is not published.',
    ],
    ['Error response from daemon: Bind for 0.0.0.0:80 failed: port is already allocated', 'Port 80 is already in use by another program.'],
    [
      'Error response from daemon: Ports are not available: exposing port TCP 127.0.0.1:5432 -> 127.0.0.1:0: listen tcp 127.0.0.1:5432: bind: address already in use',
      'Port 5432 is already in use by another program.',
    ],
    ['failed to register layer: write /usr/lib/x: no space left on device', 'The disk Docker uses is full.'],
    [
      'Error response from daemon: Mounts denied: The path /opt/koonj/data is not shared from the host and is not known to Docker.',
      'Docker Desktop is not allowed to use the data folder.',
    ],
    ['Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host', 'Docker could not reach the image registry.'],
    ['permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock', 'Your user is not allowed to use Docker.'],
  ])('%s', (text, message) => {
    expect(diagnose(text)?.message).toBe(message);
  });

  it('names the setting behind a busy port', () => {
    expect(diagnose('Bind for 0.0.0.0:8180 failed: port is already allocated', { portSettings: { 8180: 'ports.keycloak' } })?.hint).toContain(
      'koonj config set ports.keycloak',
    );
  });

  it('gives platform-specific advice for a stopped daemon', () => {
    expect(diagnose('Is the docker daemon running?', { platform: 'linux' })?.hint).toContain('systemctl');
    expect(diagnose('Is the docker daemon running?', { platform: 'win32' })?.hint).toContain('Docker Desktop');
  });

  it('leaves unknown failures alone', () => {
    expect(diagnose('service "x" has neither an image nor a build context')).toBeNull();
  });
});

describe('diagnoseServiceLogs', () => {
  it.each([
    ['keycloak', 'FATAL: password authentication failed for user "keycloak"', 0, /earlier install with different passwords/],
    ['koonj-server', 'java.lang.OutOfMemoryError: Java heap space', 1, /ran out of memory/],
    ['koonj-server', 'starting', 137, /ran out of memory/],
    ['koonj-notification-worker', 'ACCESS_REFUSED - Login was refused using authentication mechanism PLAIN', 1, /RabbitMQ rejected/],
    ['koonj-server', 'java.net.ConnectException: Connection refused', 1, /could not reach another service/],
  ])('%s: %s', (service, logs, exitCode, hint) => {
    expect(diagnoseServiceLogs(service, logs, exitCode)).toMatch(hint);
  });

  it('finds the containers compose blames', () => {
    expect(failedContainers('dependency failed to start: container koonj-keycloak-1 is unhealthy\ncontainer koonj-ui-1 exited (1)')).toEqual([
      'koonj-keycloak-1',
      'koonj-ui-1',
    ]);
  });
});

describe('explainStartFailure', () => {
  const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', notFound: false });
  const ps = [
    { Name: 'koonj-postgres-1', Service: 'postgres', State: 'running', Health: 'healthy', ExitCode: 0 },
    { Name: 'koonj-keycloak-1', Service: 'keycloak', State: 'running', Health: 'unhealthy', ExitCode: 0 },
    { Name: 'koonj-koonj-server-1', Service: 'koonj-server', State: 'created', Health: '', ExitCode: 0 },
  ].map((entry) => JSON.stringify(entry)).join('\n');

  afterEach(() => clearSecrets());

  it('reports the failing service with its redacted last log lines and a hint', async () => {
    registerSecret('kc-db-password-123');
    const run: Runner = async (_file, args) => {
      if (args.includes('ps')) return ok(ps);
      if (args.includes('logs')) {
        return ok('Starting Keycloak\nconnecting with kc-db-password-123\nFATAL: password authentication failed for user "keycloak"\n');
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    const compose = new Compose({ directory: '/d', name: 'koonj', files: ['docker-compose.yml'], profiles: [] }, { run });
    const failure = new ComposeError('docker compose failed to start the stack.', undefined, 'dependency failed to start: container koonj-keycloak-1 is unhealthy');
    const error = (await explainStartFailure(compose, failure)) as KoonjError;
    expect(error.message).toBe('keycloak is unhealthy. Also affected: koonj-server.');
    expect(error.hint).toMatch(/earlier install with different passwords/);
    expect(error.details).toEqual(['From the keycloak log:', '  FATAL: password authentication failed for user "keycloak"']);
    expect(redact('connecting with kc-db-password-123')).toBe(`connecting with ${MASK}`);
  });

  it('keeps an already-explained failure as it is', async () => {
    const explained = new ComposeError('Port 80 is already in use by another program.', 'Stop it.', '');
    const compose = new Compose({ directory: '/d', name: 'koonj', files: ['a.yml'], profiles: [] });
    expect(await explainStartFailure(compose, explained)).toBe(explained);
  });
});

describe('relevantLogLines', () => {
  it('prefers error lines and drops stack frames', () => {
    expect(
      relevantLogLines(['INFO boot', 'ERROR: Failed to obtain JDBC connection', '        at org.jboss.Foo(Foo.java:1)', 'INFO stopped']),
    ).toEqual(['ERROR: Failed to obtain JDBC connection']);
  });

  it('falls back to the last lines, shortened', () => {
    const lines = relevantLogLines(['a', 'b', 'x'.repeat(300)], 2);
    expect(lines[0]).toBe('b');
    expect(lines[1]).toHaveLength(200);
  });
});

describe('redact', () => {
  afterEach(() => clearSecrets());

  it('masks registered secrets wherever they appear, including Basic auth payloads', () => {
    registerEnvSecrets({
      KOONJ_DB_PASSWORD: 'super-secret-1',
      OPENOBSERVE_AUTHORIZATION: 'Basic b3BzQGV4YW1wbGUuY29tOnB3',
      KOONJ_LOG_LEVEL: 'DEBUG-LEVEL-LONG',
    });
    expect(redact('db=super-secret-1 auth=b3BzQGV4YW1wbGUuY29tOnB3 level=DEBUG-LEVEL-LONG')).toBe(
      `db=${MASK} auth=${MASK} level=DEBUG-LEVEL-LONG`,
    );
  });

  it('ignores values too short to be distinctive', () => {
    registerSecret('koonj');
    expect(redact('user koonj')).toBe('user koonj');
  });

  it('recognises sensitive .env keys', () => {
    for (const key of ['KOONJ_DB_PASSWORD', 'KOONJ_AGENT_CLIENT_SECRET', 'OPENOBSERVE_AUTHORIZATION', 'KOONJ_STORAGE_LOCAL_KEYS']) {
      expect(isSensitiveKey(key)).toBe(true);
    }
    expect(isSensitiveKey('KOONJ_UI_PORT')).toBe(false);
  });
});

describe('CI task log', () => {
  it('records starts, counted progress and results as plain lines', () => {
    const events: TaskEvent[] = [
      { type: 'start', id: 'pull', label: 'Download the container images' },
      { type: 'progress', id: 'pull', detail: '1/6 images', fraction: 1 / 6 },
      { type: 'progress', id: 'pull', detail: '1/6 images', fraction: 1 / 6 },
      { type: 'progress', id: 'bundle', detail: '512 KB' },
      { type: 'done', id: 'pull', detail: '6 images' },
      { type: 'fail', id: 'x', error: 'nope' },
    ];
    const tasks = events.reduce<Tasks>(tasksStateReducer, { rows: [], log: [] });
    expect(tasks.log.map((line) => `${line.symbol} ${line.text}`)).toEqual([
      '▸ Download the container images',
      '    Download the container images: 1/6 images',
      '✔ Download the container images (6 images)',
      '✖ x: nope',
    ]);
    expect(logLineFor([], { type: 'skip', id: 'apply' })?.text).toBe('apply');
  });
});

describe('Windows', () => {
  it('writes host paths with forward slashes for Docker Desktop', () => {
    expect(dockerHostPath('C:\\Users\\me\\.koonj\\data')).toBe('C:/Users/me/.koonj/data');
    expect(dockerHostPath('D:/koonj')).toBe('D:/koonj');
    expect(dockerHostPath('\\\\nas\\share')).toBe('//nas/share');
    expect(dockerHostPath('/Users/me/koonj')).toBe('/Users/me/koonj');
  });

  it('puts the Docker path into .env', () => {
    const config = KoonjConfigSchema.parse({ version: '1', dataDir: '/placeholder' });
    const env = deriveEnv({ ...config, dataDir: 'C:\\Users\\me\\koonj' }, {
      dbPassword: 'x'.repeat(12),
      keycloakAdminPassword: 'x'.repeat(12),
      keycloakDbPassword: 'x'.repeat(12),
      rabbitmqPassword: 'x'.repeat(12),
    });
    expect(env.KOONJ_DATA_MOUNT).toBe('C:/Users/me/koonj');
  });

  it('runs the PowerShell FUSE script on Windows and the shell script elsewhere', () => {
    const win = mountCommand('win32', 'C:\\koonj\\deployment');
    expect(win.command[0]).toBe('powershell');
    expect(win.command[1]).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', win.script]);
    expect(win.script).toMatch(/run-koonj-fuse\.ps1$/);
    const mac = mountCommand('darwin', '/Users/me/.koonj/deployment');
    expect(mac.command).toEqual(['sh', [mac.script]]);
    expect(mac.script).toMatch(/run-koonj-fuse\.sh$/);
    expect(defaultMountPoint('win32')).toBe('K:\\');
  });

  it('reads Java versions in both formats', () => {
    expect(javaMajor('openjdk version "21.0.5" 2024-10-15')).toBe(21);
    expect(javaMajor('java version "1.8.0_402"')).toBe(8);
    expect(javaMajor('nonsense')).toBeNull();
  });
});
