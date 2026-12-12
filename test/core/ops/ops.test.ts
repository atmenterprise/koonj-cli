import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveEnv } from '../../../src/core/config/derive.js';
import { applyEnv, envToRecord, parseEnv, serializeEnv } from '../../../src/core/config/envfile.js';
import { KoonjConfigSchema } from '../../../src/core/config/schema.js';
import { completeSecrets } from '../../../src/core/config/secrets.js';
import { parseProgressLine } from '../../../src/core/docker/compose.js';
import type { RunResult, Runner } from '../../../src/core/exec.js';
import { getConfig, managedEnvKeys, MASK, setConfig, setPath } from '../../../src/core/ops/configure.js';
import { defaultDeps, type Deps } from '../../../src/core/ops/context.js';
import { writeEnvDocument } from '../../../src/core/ops/deployment.js';
import { failures, runDoctor } from '../../../src/core/ops/doctor.js';
import { overall, summarise } from '../../../src/core/ops/lifecycle.js';
import { koonjPaths } from '../../../src/core/state/paths.js';
import { readState, writeState } from '../../../src/core/state/state.js';
import { counter, task, type TaskEvent } from '../../../src/core/tasks.js';
import { tasksReducer } from '../../../src/ui/components.js';

const template = await readFile(join(import.meta.dirname, '../../fixtures/env.example'), 'utf8');
const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', notFound: false });

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'koonj-ops-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function depsWith(run: Runner, platform: NodeJS.Platform = 'darwin'): Deps {
  return defaultDeps({ paths: koonjPaths(home), runners: { run, stream: async () => ok(), redirect: async () => ok(), interactive: async () => 0 }, platform, env: {} });
}

/** Writes an installed state + .env as `koonj install` would. */
async function seedInstall(deps: Deps) {
  const config = KoonjConfigSchema.parse({ version: '1.2.3', dataDir: join(home, 'data') });
  const secrets = completeSecrets(config);
  await writeEnvDocument(deps.paths, applyEnv(parseEnv(template), deriveEnv(config, secrets)));
  const now = new Date().toISOString();
  await writeState(deps.paths.stateFile, { schemaVersion: 1, version: '1.2.3', installedAt: now, updatedAt: now, config });
  return { config, secrets };
}

describe('tasks', () => {
  it('emits start/done around a step and fail on error', async () => {
    const events: TaskEvent[] = [];
    await task((e) => events.push(e), 'a', 'Step A', async (progress) => {
      progress('half', 0.5);
      return 3;
    }, (n) => `${n} things`);
    await expect(task((e) => events.push(e), 'b', 'Step B', async () => { throw new Error('boom\nmore'); })).rejects.toThrow('boom');
    expect(events).toEqual([
      { type: 'start', id: 'a', label: 'Step A' },
      { type: 'progress', id: 'a', detail: 'half', fraction: 0.5 },
      { type: 'done', id: 'a', detail: '3 things' },
      { type: 'start', id: 'b', label: 'Step B' },
      { type: 'fail', id: 'b', error: 'boom' },
    ]);
  });

  it('folds events into task rows', () => {
    const rows = ([
      { type: 'start', id: 'a', label: 'A' },
      { type: 'progress', id: 'a', detail: '1/2' },
      { type: 'done', id: 'a', detail: 'ok' },
      { type: 'start', id: 'b', label: 'B' },
      { type: 'fail', id: 'b', error: 'nope' },
      { type: 'skip', id: 'c', detail: 'later' },
    ] satisfies TaskEvent[]).reduce(tasksReducer, [] as ReturnType<typeof tasksReducer>);
    expect(rows).toEqual([
      { id: 'a', label: 'A', state: 'done', detail: 'ok' },
      { id: 'b', label: 'B', state: 'fail', detail: 'nope' },
      { id: 'c', label: 'c', state: 'skip', detail: 'later' },
    ]);
  });

  it('counts distinct items once', () => {
    const seen: string[] = [];
    const count = counter(2, (detail) => seen.push(detail), 'images');
    count('a');
    count('a');
    count('b');
    expect(seen).toEqual(['1/2 images', '2/2 images']);
  });
});

describe('parseProgressLine', () => {
  it.each([
    [' Image postgres:18-alpine Pulled ', { kind: 'image', name: 'postgres:18-alpine', status: 'Pulled' }],
    [' Container koonj-keycloak-1  Healthy', { kind: 'container', name: 'koonj-keycloak-1', status: 'Healthy' }],
    [' koonj-server Pulled', { kind: 'service', name: 'koonj-server', status: 'Pulled' }],
  ])('parses %j', (line, expected) => {
    expect(parseProgressLine(line)).toEqual(expected);
  });

  it('ignores other output', () => {
    expect(parseProgressLine('Error response from daemon: not found')).toBeNull();
  });
});

describe('status summary', () => {
  const container = (service: string, state: string, health = '') => ({ container: `k-${service}-1`, service, state, health, exitCode: 0, status: '' });

  it('marks missing services and computes the overall state', () => {
    const services = summarise(['postgres', 'koonj-ui'], [container('postgres', 'running', 'healthy')]);
    expect(services[1]).toEqual({ service: 'koonj-ui', state: 'not created', health: '', status: '' });
    expect(overall(services)).toBe('degraded');
    expect(overall(summarise(['postgres'], [container('postgres', 'running', 'healthy')]))).toBe('running');
    expect(overall(summarise(['postgres'], [container('postgres', 'running', 'starting')]))).toBe('starting');
    expect(overall(summarise(['postgres'], [container('postgres', 'exited')]))).toBe('stopped');
    expect(overall(summarise(['a', 'b'], [container('a', 'running'), container('b', 'running', 'unhealthy')]))).toBe('degraded');
  });
});

describe('doctor', () => {
  const docker: Runner = async (_file, args) => {
    if (args[0] === 'version') return ok(JSON.stringify({ Client: { Version: '27.0.0' }, Server: { Version: '27.0.0' } }));
    if (args[0] === 'compose') return ok('2.29.0');
    if (args[0] === 'info') return ok(JSON.stringify({ MemTotal: 3 * 1024 ** 3, Architecture: 'aarch64' }));
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  it('fails on too little Docker memory', async () => {
    const checks = await runDoctor(depsWith(docker));
    expect(failures(checks).map((check) => check.id)).toEqual(['memory']);
  });

  it('refuses the FUSE gateway on a non-Linux host', async () => {
    const config = KoonjConfigSchema.parse({ version: '1', dataDir: home, ports: { ui: 18_999, keycloak: 18_998, postgres: 18_997 }, fuse: { enabled: true } });
    const checks = await runDoctor(depsWith(docker, 'darwin'), { config });
    expect(failures(checks).map((check) => check.id)).toEqual(['memory', 'fuse-platform']);
  });
});

describe('config', () => {
  it('sets dotted paths, creating and removing sections', () => {
    const config = KoonjConfigSchema.parse({ version: '1', dataDir: '/d', smtp: { host: 'mail' } });
    expect(setPath(config, 'ports.ui', 8080)).toMatchObject({ ports: { ui: 8080, keycloak: 8180 } });
    expect(setPath(config, 'smtp.host', undefined)).not.toHaveProperty('smtp');
  });

  it('lists the .env keys it manages', () => {
    const keys = managedEnvKeys(KoonjConfigSchema.parse({ version: '1', dataDir: '/d' }));
    expect(keys).toContain('KOONJ_PUBLIC_UI_URL');
    expect(keys).toContain('OPENOBSERVE_AUTHORIZATION');
    expect(keys).not.toContain('KOONJ_LOG_LEVEL');
  });

  it('changes a setting and re-derives every value that depends on it', async () => {
    const deps = depsWith(async () => ok());
    const { secrets } = await seedInstall(deps);
    const result = await setConfig(deps, 'host', 'koonj.lan');
    expect(result.uiUrlChanged).toBe(true);
    const env = envToRecord(parseEnv(await readFile(deps.paths.envFile, 'utf8')));
    expect(env).toMatchObject({
      KOONJ_PUBLIC_UI_URL: 'http://koonj.lan',
      KOONJ_CORS_ALLOWED_ORIGINS: 'http://koonj.lan',
      KOONJ_KEYCLOAK_EXTERNAL_URL: 'http://koonj.lan:8180',
      KOONJ_UI_BIND: '0.0.0.0',
      KOONJ_DB_PASSWORD: secrets.dbPassword,
    });
    expect((await readState(deps.paths.stateFile))?.config.host).toBe('koonj.lan');
  });

  it('leaves everything unchanged when compose rejects the result', async () => {
    let calls = 0;
    const deps = depsWith(async () => (++calls > 0 ? { exitCode: 1, stdout: '', stderr: 'bad', notFound: false } : ok()));
    await seedInstall(deps);
    const before = await readFile(deps.paths.envFile, 'utf8');
    await expect(setConfig(deps, 'ports.ui', '8080')).rejects.toThrow(/validate/);
    expect(await readFile(deps.paths.envFile, 'utf8')).toBe(before);
    expect((await readState(deps.paths.stateFile))?.config.ports.ui).toBe(80);
  });

  it.each([
    ['KOONJ_DB_PASSWORD', 'x', /cannot be changed here/],
    ['KOONJ_PUBLIC_UI_URL', 'x', /managed by the koonj CLI/],
    ['ports.ui', 'eighty', /whole number/],
    ['ports.ui', '8180', /already used for/],
    ['fuse.enabled', 'true', /Linux/],
    ['nope', 'x', /Unknown setting/],
  ])('refuses %s=%s', async (key, value, message) => {
    const deps = depsWith(async () => ok());
    await seedInstall(deps);
    await expect(setConfig(deps, key, value)).rejects.toThrow(message);
  });

  it('sets unmanaged .env keys directly', async () => {
    const deps = depsWith(async () => ok());
    await seedInstall(deps);
    await setConfig(deps, 'KOONJ_LOG_LEVEL', 'DEBUG');
    expect(serializeEnv(parseEnv(await readFile(deps.paths.envFile, 'utf8')))).toContain('KOONJ_LOG_LEVEL=DEBUG\n');
  });

  it('masks secrets unless revealed', async () => {
    const deps = depsWith(async () => ok());
    const { secrets } = await seedInstall(deps);
    expect(await getConfig(deps, 'KOONJ_DB_PASSWORD')).toEqual([{ key: 'KOONJ_DB_PASSWORD', value: MASK, secret: true }]);
    expect((await getConfig(deps, 'KOONJ_DB_PASSWORD', true))[0]?.value).toBe(secrets.dbPassword);
    expect(await getConfig(deps, 'ports')).toEqual([
      { key: 'ports.ui', value: '80', secret: false },
      { key: 'ports.keycloak', value: '8180', secret: false },
      { key: 'ports.postgres', value: '5432', secret: false },
      { key: 'ports.openobserve', value: '5080', secret: false },
      { key: 'ports.uiHttps', value: '443', secret: false },
      { key: 'ports.keycloakHttps', value: '8543', secret: false },
    ]);
  });

  it('explains when Koonj is not installed', async () => {
    await expect(getConfig(depsWith(async () => ok()))).rejects.toThrow(/not installed/);
  });
});
