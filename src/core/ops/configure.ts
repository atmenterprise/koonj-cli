import { applyEnv } from '../config/envfile.js';
import { deriveEnv, isSecretKey, signInUrls, uiUrl } from '../config/derive.js';
import type { KoonjConfig } from '../config/schema.js';
import { completeSecrets } from '../config/secrets.js';
import { KoonjError } from '../errors.js';
import { MASK, isSensitiveKey } from '../redact.js';

export { MASK };
import { writeState } from '../state/state.js';
import { task, type Emit } from '../tasks.js';
import { composeFor, isRunning, keycloakAdminFor, loadInstallation, type Deps } from './context.js';
import { assertSupportsTls, ensureDataDir, writeEnvDocument } from './deployment.js';
import { failures, runDoctor } from './doctor.js';
import { parseConfig, startStack } from './install.js';
import { tlsChecks } from './tls.js';

type Kind = 'string' | 'number' | 'boolean';

/** Settings `koonj config set` understands, by dotted path into {@link KoonjConfig}. */
export const CONFIG_KEYS: Record<string, { kind: Kind; description: string; secret?: boolean }> = {
  host: { kind: 'string', description: 'Hostname or IP address browsers use' },
  scheme: { kind: 'string', description: 'Console URL scheme behind a TLS proxy: http or https' },
  'ports.ui': { kind: 'number', description: 'Console port' },
  'ports.keycloak': { kind: 'number', description: 'Keycloak port' },
  'ports.postgres': { kind: 'number', description: 'PostgreSQL port (bound to 127.0.0.1)' },
  'ports.openobserve': { kind: 'number', description: 'OpenObserve port' },
  'ports.uiHttps': { kind: 'number', description: 'Console HTTPS port' },
  'ports.keycloakHttps': { kind: 'number', description: 'Keycloak HTTPS port' },
  'publicUrls.ui': { kind: 'string', description: 'Console URL behind a reverse proxy' },
  'publicUrls.keycloak': { kind: 'string', description: 'Keycloak URL behind a reverse proxy' },
  'tls.mode': { kind: 'string', description: 'http, both (HTTP and HTTPS) or redirect (HTTPS only)' },
  'tls.certDir': { kind: 'string', description: 'Folder with the HTTPS certificate and key' },
  'tls.certFile': { kind: 'string', description: 'Certificate file in tls.certDir' },
  'tls.keyFile': { kind: 'string', description: 'Private key file in tls.certDir' },
  'tls.keycloakCertFile': { kind: 'string', description: 'Separate certificate for Keycloak, in tls.certDir' },
  'tls.keycloakKeyFile': { kind: 'string', description: 'Separate private key for Keycloak, in tls.certDir' },
  'tls.hstsMaxAge': { kind: 'number', description: 'HSTS lifetime in seconds (redirect mode only)' },
  'tls.caBundle': { kind: 'string', description: 'PEM file of private CAs to trust' },
  'tls.internalDir': { kind: 'string', description: 'Folder with certificates for PostgreSQL and RabbitMQ' },
  dataDir: { kind: 'string', description: 'Host directory mounted into koonj-server' },
  'observability.enabled': { kind: 'boolean', description: 'Run OpenObserve for logs, metrics and traces' },
  'observability.rootEmail': { kind: 'string', description: 'OpenObserve admin email' },
  'smtp.host': { kind: 'string', description: 'SMTP server (empty removes SMTP)' },
  'smtp.port': { kind: 'number', description: 'SMTP port' },
  'smtp.username': { kind: 'string', description: 'SMTP username' },
  'smtp.password': { kind: 'string', description: 'SMTP password', secret: true },
  'smtp.from': { kind: 'string', description: 'Sender address' },
  'smtp.tls': { kind: 'string', description: 'STARTTLS, SSL or NONE' },
  'fuse.enabled': { kind: 'boolean', description: 'FUSE gateway (Linux only)' },
  'fuse.smb': { kind: 'boolean', description: 'SMB gateway on top of FUSE (Linux only)' },
  'fuse.mountPoint': { kind: 'string', description: 'Host path the FUSE gateway mounts' },
};

/** .env keys `koonj config set` derives itself; setting them directly would be overwritten. */
export function managedEnvKeys(config: KoonjConfig): Set<string> {
  const maximal: KoonjConfig = {
    ...config,
    observability: { enabled: true, rootEmail: config.observability.rootEmail ?? 'x@example.com' },
    smtp: config.smtp ?? { host: 'x', port: 587, tls: 'STARTTLS' },
    fuse: { ...config.fuse, enabled: true, smb: true },
    tls: { ...config.tls, mode: 'redirect', certDir: '/x', caBundle: '/x', internalDir: '/x' },
  };
  const secrets = completeSecrets(maximal);
  return new Set([...Object.keys(deriveEnv(maximal, secrets)), 'KOONJ_AGENT_CLIENT_SECRET']);
}


export interface ConfigEntry {
  key: string;
  value: string;
  secret: boolean;
}

function flatten(value: unknown, prefix = ''): [string, unknown][] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [[prefix, value]];
  return Object.entries(value).flatMap(([key, inner]) => flatten(inner, prefix ? `${prefix}.${key}` : key));
}

/** All settings, or one setting / .env key. Secrets are masked unless `reveal`. */
export async function getConfig(deps: Deps, key?: string, reveal = false): Promise<ConfigEntry[]> {
  const install = await loadInstallation(deps);
  const show = (value: string, secret: boolean) => (secret && !reveal && value !== '' ? MASK : value);

  if (key === undefined) {
    const entries = flatten(install.config).map(([k, v]) => ({ key: k, value: String(v), secret: false }));
    if (install.config.smtp) {
      const password = install.env.KOONJ_MAIL_PASSWORD ?? '';
      entries.push({ key: 'smtp.password', value: show(password, true), secret: true });
    }
    return entries;
  }
  if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
    if (!(key in install.env)) throw new KoonjError(`${key} is not set in .env.`);
    const secret = isSecretKey(key) || isSensitiveKey(key);
    return [{ key, value: show(install.env[key] ?? '', secret), secret }];
  }
  if (key === 'smtp.password') return [{ key, value: show(install.env.KOONJ_MAIL_PASSWORD ?? '', true), secret: true }];
  const entries = flatten(install.config).filter(([k]) => k === key || k.startsWith(`${key}.`));
  if (entries.length === 0) {
    if (key in CONFIG_KEYS) return [{ key, value: '', secret: false }];
    throw new KoonjError(`Unknown setting: ${key}`, `Settings: ${Object.keys(CONFIG_KEYS).join(', ')}`);
  }
  return entries.map(([k, v]) => ({ key: k, value: String(v), secret: false }));
}

function parseValue(key: string, kind: Kind, raw: string): unknown {
  if (raw === '') return undefined;
  if (kind === 'number') {
    const value = Number(raw);
    if (!Number.isInteger(value)) throw new KoonjError(`${key} must be a whole number.`);
    return value;
  }
  if (kind === 'boolean') {
    if (/^(true|yes|on|1)$/i.test(raw)) return true;
    if (/^(false|no|off|0)$/i.test(raw)) return false;
    throw new KoonjError(`${key} must be true or false.`);
  }
  return raw;
}

/** Returns a copy of the config with one dotted path set (undefined removes it). */
export function setPath(config: KoonjConfig, key: string, value: unknown): Record<string, unknown> {
  const copy = structuredClone(config) as unknown as Record<string, unknown>;
  const parts = key.split('.');
  const last = parts.pop() ?? '';
  let node = copy;
  for (const part of parts) {
    if (typeof node[part] !== 'object' || node[part] === null) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  if (value === undefined) delete node[last];
  else node[last] = value;
  if (key === 'smtp.host' && value === undefined) delete copy.smtp;
  return copy;
}

export interface SetResult {
  key: string;
  /** Whether the running stack must be recreated for the change to take effect. */
  applyNeeded: boolean;
  uiUrlChanged: boolean;
}

/**
 * Changes one setting (dotted path) or one unmanaged .env key, validating
 * the result before anything is written.
 */
export async function setConfig(deps: Deps, key: string, raw: string): Promise<SetResult> {
  const install = await loadInstallation(deps);

  if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
    if (isSecretKey(key) && key !== 'KOONJ_MAIL_PASSWORD') {
      throw new KoonjError(
        `${key} cannot be changed here.`,
        'PostgreSQL, Keycloak and RabbitMQ keep their passwords in their data volumes; changing .env alone would lock Koonj out.',
      );
    }
    if (managedEnvKeys(install.config).has(key) && key !== 'KOONJ_MAIL_PASSWORD') {
      throw new KoonjError(`${key} is managed by the koonj CLI.`, `Change the setting it comes from instead (see \`koonj config get\`).`);
    }
    await writeEnvDocument(deps.paths, applyEnv(install.envDoc, { [key]: raw }));
    return { key, applyNeeded: true, uiUrlChanged: false };
  }

  if (key === 'smtp.password') {
    if (!install.config.smtp) throw new KoonjError('Set smtp.host first.');
    await writeEnvDocument(deps.paths, applyEnv(install.envDoc, { KOONJ_MAIL_PASSWORD: raw }));
    return { key, applyNeeded: true, uiUrlChanged: false };
  }

  const spec = CONFIG_KEYS[key];
  if (!spec) throw new KoonjError(`Unknown setting: ${key}`, `Settings: ${Object.keys(CONFIG_KEYS).join(', ')}`);
  const next = parseConfig(setPath(install.config, key, parseValue(key, spec.kind, raw)) as KoonjConfig);
  if (next.fuse.enabled && deps.platform !== 'linux') {
    throw new KoonjError('The FUSE and SMB gateways need a Linux Docker host.', 'To use the catalog as a drive or folder on this computer, run `koonj mount`.');
  }

  if (key.startsWith('tls.')) {
    await assertSupportsTls(deps.paths.deploymentDir, next);
    // Before anything is saved: a certificate Koonj cannot use would take a working install down.
    const failed = failures(await tlsChecks(next, deps));
    if (failed.length > 0) throw new KoonjError(failed.map((check) => check.message).join('\n'), failed[0]?.hint);
  }

  const secrets = completeSecrets(next, install.secrets);
  await writeEnvDocument(deps.paths, applyEnv(install.envDoc, deriveEnv(next, secrets)));
  try {
    await composeFor(next, deps).validate();
  } catch (error) {
    await writeEnvDocument(deps.paths, install.envDoc);
    throw error;
  }
  await writeState(deps.paths.stateFile, { ...install.state, config: next, updatedAt: deps.now().toISOString() });
  return { key, applyNeeded: true, uiUrlChanged: uiUrl(next) !== uiUrl(install.config) };
}

/**
 * Recreates whatever the configuration change affects (`up` only touches
 * containers whose settings changed) and keeps Keycloak's console client in
 * step with the public URL.
 */
export async function applyConfig(deps: Deps, emit: Emit): Promise<void> {
  const install = await loadInstallation(deps);
  if (!(await isRunning(install.compose))) {
    emit({ type: 'skip', id: 'apply', detail: 'Koonj is not running; changes apply on the next `koonj start`.' });
    return;
  }
  const warnings = await task(emit, 'preflight', 'Check the new settings', async () => {
    const checks = await runDoctor(deps, { config: install.config, stackRunning: true });
    const failed = failures(checks);
    if (failed.length > 0) throw new KoonjError(failed.map((check) => check.message).join('\n'));
    await ensureDataDir(install.config);
    await install.compose.validate();
    return checks.filter((check) => check.status === 'warn' && check.id.startsWith('tls-'));
  });
  for (const { id, message, hint } of warnings) {
    emit({ type: 'start', id, label: 'Check the certificates' });
    emit({ type: 'warn', id, detail: hint ? `${message} ${hint}` : message });
  }
  await task(emit, 'apply', 'Apply the changes', (progress) => startStack(install.compose, progress));
  await task(emit, 'keycloak', 'Update the console sign-in URL', async () => {
    const changed = await keycloakAdminFor(install.config, install.env, deps).setConsoleUrls(signInUrls(install.config));
    return changed;
  }, (changed) => (changed ? 'updated' : 'unchanged'));
}
