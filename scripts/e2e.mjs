#!/usr/bin/env node
/**
 * End-to-end test against real Docker: install Koonj with the built CLI,
 * check that it works, exercise a few commands, then remove everything.
 *
 *   npm run build && npm run e2e -- [--release <version> | --manifest <url|path>] [--keep]
 *
 * Uses its own KOONJ_HOME and Compose project (koonj-e2e), so it never
 * touches a real install. Set KOONJ_E2E_CLI to test a standalone binary.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    release: { type: 'string' },
    manifest: { type: 'string' },
    keep: { type: 'boolean', default: false },
    'ui-port': { type: 'string', default: '18080' },
    'skip-if-unreleased': { type: 'boolean', default: false },
  },
});

// Until a Koonj release with a CLI bundle is published, there is nothing to install.
// Skip (visibly) only when every source answers 404; any other failure is a real one.
if (options['skip-if-unreleased'] && !options.manifest) {
  const { locateRelease, releaseCandidates } = await import('../dist/core/bundle/fetch.js');
  const release = options.release ? { release: options.release } : {};
  try {
    const found = await locateRelease(releaseCandidates(release, process.env));
    console.log(`Testing Koonj ${found.manifest.version} from ${found.location}`);
  } catch (error) {
    const text = `${error.message} ${error.hint ?? ''} ${error.cause?.message ?? ''}`;
    if (!/HTTP 404/.test(error.message) || /Could not|rate limit/i.test(text)) throw error;
    console.log(`::notice title=E2E skipped::No Koonj release is published yet (${error.message}). The test runs once one is.`);
    process.exit(0);
  }
}

const uiPort = Number(options['ui-port']);
const home = mkdtempSync(join(tmpdir(), 'koonj-e2e-'));
const env = { ...process.env, CI: '1', KOONJ_HOME: home, KOONJ_PROJECT_NAME: 'koonj-e2e', NO_COLOR: '1' };
const cli = process.env.KOONJ_E2E_CLI ? [process.env.KOONJ_E2E_CLI] : [process.execPath, 'dist/main.js'];

function koonj(args, { capture = false, allowFailure = false } = {}) {
  console.log(`\n$ koonj ${args.join(' ')}`);
  const result = spawnSync(cli[0], [...cli.slice(1), ...args], { env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) throw new Error(`koonj ${args.join(' ')} exited with ${result.status}`);
  return result;
}

function check(condition, message) {
  if (!condition) throw new Error(`Check failed: ${message}`);
  console.log(`  ✔ ${message}`);
}

/** Retries an HTTP check: a service can report healthy a moment before its proxy route answers. */
async function httpCheck(url, accept, message, attempts = 30) {
  let last = 'no response';
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      const body = await response.text();
      if (accept(response, body)) return check(true, message);
      last = `HTTP ${response.status}: ${body.slice(0, 200)}`;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  check(false, `${message} (${url} → ${last})`);
}

function assertAllHealthy(label) {
  const status = JSON.parse(koonj(['status', '--json'], { capture: true, allowFailure: true }).stdout);
  for (const service of status.services) {
    check(service.state === 'running' && ['healthy', ''].includes(service.health), `${label}: ${service.service} is ${service.state}${service.health ? ` (${service.health})` : ''}`);
  }
  check(status.overall === 'running', `${label}: Koonj reports ${status.overall}`);
  return status;
}

let failed = false;
try {
  koonj(['--version']);
  koonj(['doctor']);
  koonj([
    'install',
    '--yes',
    '--ui-port',
    String(uiPort),
    ...(options.manifest ? ['--manifest', options.manifest] : []),
    ...(options.release ? ['--release', options.release] : []),
  ]);

  const status = assertAllHealthy('after install');
  const ui = `http://127.0.0.1:${uiPort}`;
  await httpCheck(`${ui}/`, (r, body) => r.ok && /<html/i.test(body), 'the console is served');
  // koonj-server has no published port: this goes through the console's nginx proxy.
  await httpCheck(`${ui}/actuator/health`, (r, body) => r.ok && JSON.parse(body).status === 'UP', 'koonj-server is UP through the console proxy');
  await httpCheck(`${ui}/api/v1/catalog/files`, (r) => r.status === 401 || r.status === 403, 'the API is proxied and requires sign-in');
  await httpCheck(
    'http://127.0.0.1:8180/realms/koonj/.well-known/openid-configuration',
    (r, body) => r.ok && JSON.parse(body).issuer.endsWith('/realms/koonj'),
    'Keycloak serves the koonj realm',
  );
  check(status.urls.console === `http://localhost:${uiPort}`, `status reports the console at ${status.urls.console}`);

  koonj(['backup']);
  koonj(['restart']);
  assertAllHealthy('after restart');
  console.log('\nEnd-to-end test passed.');
} catch (error) {
  failed = true;
  console.error(`\n${error instanceof Error ? error.message : error}`);
  koonj(['status'], { allowFailure: true });
  koonj(['logs', '--tail', '80'], { allowFailure: true });
} finally {
  if (options.keep) {
    console.log(`\nLeft running (--keep). KOONJ_HOME=${home} KOONJ_PROJECT_NAME=koonj-e2e`);
  } else {
    koonj(['uninstall', '--purge', '--yes'], { allowFailure: true });
    rmSync(home, { recursive: true, force: true });
  }
}
process.exitCode = failed ? 1 : 0;
