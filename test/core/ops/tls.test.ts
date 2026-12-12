import { generateKeyPairSync } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveEnv } from '../../../src/core/config/derive.js';
import { applyEnv, envToRecord, parseEnv } from '../../../src/core/config/envfile.js';
import { KoonjConfigSchema, type KoonjConfigInput } from '../../../src/core/config/schema.js';
import { completeSecrets } from '../../../src/core/config/secrets.js';
import type { RunResult } from '../../../src/core/exec.js';
import { applyConfig, setConfig } from '../../../src/core/ops/configure.js';
import { defaultDeps, type Deps } from '../../../src/core/ops/context.js';
import { assertSupportsTls, writeEnvDocument } from '../../../src/core/ops/deployment.js';
import { tlsChecks } from '../../../src/core/ops/tls.js';
import { koonjPaths } from '../../../src/core/state/paths.js';
import { readState, writeState } from '../../../src/core/state/state.js';
import type { TaskEvent } from '../../../src/core/tasks.js';

const fixtures = join(import.meta.dirname, '../../fixtures');
const OVERLAYS = ['docker-compose.tls.yml', 'docker-compose.tls-internal.yml', 'docker-compose.ca.yml'];
const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', notFound: false });

let home: string;
let certs: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'koonj-tls-'));
  certs = join(home, 'certs');
  await cp(join(fixtures, 'tls'), certs, { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  const run = async () => ok();
  return defaultDeps({ paths: koonjPaths(home), runners: { run, stream: run, redirect: run, interactive: async () => 0 }, platform: 'darwin', env: {}, ...overrides });
}

const parse = (overrides: Partial<KoonjConfigInput>) => KoonjConfigSchema.parse({ version: '1.2.3', dataDir: join(home, 'data'), host: 'koonj.lan', ...overrides });
const https = (tls: KoonjConfigInput['tls'] = {}, rest: Partial<KoonjConfigInput> = {}) => parse({ tls: { mode: 'redirect', certDir: certs, ...tls }, ...rest });

describe('tlsChecks', () => {
  it('has nothing to check without HTTPS', async () => {
    expect(await tlsChecks(parse({}), makeDeps())).toEqual([]);
  });

  it('accepts a matching certificate for every use', async () => {
    const checks = await tlsChecks(https({ internalDir: certs, caBundle: join(certs, 'ca.crt') }), makeDeps());
    expect(checks.map((check) => [check.id, check.status])).toEqual([
      ['tls-certificate', 'pass'],
      ['tls-internal', 'pass'],
      ['tls-ca-bundle', 'pass'],
    ]);
  });

  it('warns about names the certificate does not cover', async () => {
    const [check] = await tlsChecks(https({}, { publicUrls: { keycloak: 'https://auth.example.com' } }), makeDeps());
    expect(check).toMatchObject({ status: 'warn', message: expect.stringMatching(/does not cover auth\.example\.com,/) });
    expect(await tlsChecks(https({}, { host: '192.168.1.20' }), makeDeps())).toMatchObject([{ status: 'pass' }]);
    expect(await tlsChecks(https({}, { host: '192.168.1.21' }), makeDeps())).toMatchObject([{ status: 'warn' }]);
  });

  it('warns when the console certificate has expired, and fails when an internal one has', async () => {
    const later = makeDeps({ now: () => new Date('2400-01-01') });
    expect(await tlsChecks(https({ internalDir: certs }), later)).toMatchObject([
      { id: 'tls-certificate', status: 'warn', message: expect.stringMatching(/expired on/) },
      { id: 'tls-internal', status: 'fail', message: expect.stringMatching(/expired on/) },
    ]);
  });

  it('fails on a missing folder or file', async () => {
    expect(await tlsChecks(https({ certDir: join(home, 'nope') }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/folder .* does not exist/) }]);
    expect(await tlsChecks(https({ keyFile: 'other.key' }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/other\.key does not exist/) }]);
  });

  it('fails on a key that does not match, or has a passphrase', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await writeFile(join(certs, 'other.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
    await writeFile(join(certs, 'locked.key'), privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }));
    expect(await tlsChecks(https({ keyFile: 'other.key' }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/does not belong/) }]);
    expect(await tlsChecks(https({ keyFile: 'locked.key' }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/unencrypted/) }]);
    expect(await tlsChecks(https({ keycloakCertFile: 'tls.crt', keycloakKeyFile: 'other.key' }), makeDeps())).toMatchObject([
      { id: 'tls-certificate', status: 'pass' },
      { id: 'tls-keycloak-certificate', status: 'fail' },
    ]);
  });

  it('fails on a CA bundle without certificates', async () => {
    expect(await tlsChecks(parse({ tls: { caBundle: join(certs, 'tls.key') } }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/not a PEM certificate/) }]);
  });

  it('refuses files inside deployment/, which upgrades replace', async () => {
    const inside = join(makeDeps().paths.deploymentDir, 'certs');
    await cp(certs, inside, { recursive: true });
    expect(await tlsChecks(https({ certDir: inside }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/upgrades replace/) }]);
  });

  it.skipIf(process.platform === 'win32')('refuses links that lead out of the mounted folder', async () => {
    const live = join(home, 'live');
    await mkdir(live);
    for (const file of ['tls.crt', 'tls.key']) await symlink(join(certs, file), join(live, file));
    expect(await tlsChecks(https({ certDir: live }), makeDeps())).toMatchObject([{ status: 'fail', message: expect.stringMatching(/outside the certificate folder/) }]);
    expect(await tlsChecks(https({ certDir: home, certFile: 'live/tls.crt', keyFile: 'live/tls.key' }), makeDeps())).toMatchObject([{ status: 'pass' }]);
  });
});

describe('config set tls.*', () => {
  async function seed(deps: Deps, overlays = OVERLAYS) {
    const config = parse({});
    const template = parseEnv(await readFile(join(fixtures, 'env.example'), 'utf8'));
    await writeEnvDocument(deps.paths, applyEnv(template, deriveEnv(config, completeSecrets(config))));
    for (const file of overlays) await writeFile(join(deps.paths.deploymentDir, file), 'services: {}\n');
    const now = new Date().toISOString();
    await writeState(deps.paths.stateFile, { schemaVersion: 1, version: '1.2.3', installedAt: now, updatedAt: now, config });
  }
  const readEnv = async (deps: Deps) => envToRecord(parseEnv(await readFile(deps.paths.envFile, 'utf8')));

  it('turns HTTPS on and off again', async () => {
    const deps = makeDeps();
    await seed(deps);
    const before = await readEnv(deps);
    await expect(setConfig(deps, 'tls.mode', 'redirect')).rejects.toThrow(/Set tls\.certDir first/);
    await setConfig(deps, 'tls.certDir', certs);
    expect((await setConfig(deps, 'tls.mode', 'redirect')).uiUrlChanged).toBe(true);
    expect(await readEnv(deps)).toMatchObject({ KOONJ_TLS_MODE: 'redirect', KOONJ_PUBLIC_UI_URL: 'https://koonj.lan', KOONJ_KEYCLOAK_EXTERNAL_URL: 'https://koonj.lan:8543' });

    await setConfig(deps, 'tls.mode', 'http');
    const after = await readEnv(deps);
    for (const key of ['KOONJ_TLS_MODE', 'KOONJ_PUBLIC_UI_URL', 'KOONJ_CORS_ALLOWED_ORIGINS', 'KOONJ_KEYCLOAK_EXTERNAL_URL', 'KOONJ_KEYCLOAK_BIND']) {
      expect(after[key], key).toBe(before[key]);
    }
  });

  it('saves nothing when the certificate is unusable', async () => {
    const deps = makeDeps();
    await seed(deps);
    await setConfig(deps, 'tls.certDir', certs);
    await rm(join(certs, 'tls.key'));
    await expect(setConfig(deps, 'tls.mode', 'both')).rejects.toThrow(/tls\.key does not exist/);
    expect((await readState(deps.paths.stateFile))?.config.tls.mode).toBe('http');
    expect((await readEnv(deps)).KOONJ_TLS_MODE).toBe('http');
  });

  it('explains that an older release has no HTTPS support', async () => {
    const deps = makeDeps();
    await seed(deps, []);
    await setConfig(deps, 'tls.certDir', certs);
    await expect(setConfig(deps, 'tls.mode', 'redirect')).rejects.toThrow('Koonj 1.2.3 does not support tls.mode.');
    await expect(assertSupportsTls(deps.paths.deploymentDir, parse({}))).resolves.toBeUndefined();
  });

  it('gives Keycloak both console URLs, over its local HTTP port, and reports certificate warnings', async () => {
    const puts: { redirectUris: string[] }[] = [];
    const urls: string[] = [];
    const run = async (_file: string, args: readonly string[]) => {
      if (args[0] === 'version') return ok(JSON.stringify({ Client: { Version: '27.0.0' }, Server: { Version: '27.0.0' } }));
      if (args[0] === 'info') return ok(JSON.stringify({ MemTotal: 8 * 1024 ** 3, Architecture: 'aarch64', OSType: 'linux' }));
      if (args[0] === 'compose' && args[1] === 'version') return ok('2.29.0');
      if (args.includes('ps')) return ok(JSON.stringify({ Name: 'k-1', Service: 'keycloak', State: 'running' }));
      return ok();
    };
    const deps = makeDeps({
      runners: { run, stream: run, redirect: async () => ok(), interactive: async () => 0 },
      fetchImpl: async (input, init) => {
        urls.push(String(input));
        if (String(input).endsWith('/token')) return new Response(JSON.stringify({ access_token: 't' }));
        if (init?.method === 'PUT') {
          puts.push(JSON.parse(String(init.body)) as { redirectUris: string[] });
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify([{ id: 'ui', clientId: 'koonj-ui', redirectUris: ['http://koonj.lan/*'] }]));
      },
    });
    await seed(deps);
    await setConfig(deps, 'publicUrls.keycloak', 'https://auth.example.com:8543');
    await setConfig(deps, 'tls.certDir', certs);
    await setConfig(deps, 'tls.mode', 'both');
    const events: TaskEvent[] = [];
    await applyConfig(deps, (event) => events.push(event));
    expect(puts).toMatchObject([{ redirectUris: ['https://koonj.lan/*', 'http://localhost/*'], attributes: { 'post.logout.redirect.uris': 'https://koonj.lan/*##http://localhost/*' } }]);
    expect(urls.every((url) => url.startsWith('http://127.0.0.1:8180/'))).toBe(true);
    expect(events).toContainEqual({ type: 'warn', id: 'tls-certificate', detail: expect.stringMatching(/does not cover auth\.example\.com/) });
  });
});
