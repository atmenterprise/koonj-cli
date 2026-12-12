/**
 * End-to-end checks of config → .env → Keycloak realm, across the install
 * shapes the CLI supports (local laptop and single server, over HTTP or HTTPS), using the
 * real .env.example and realm file.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveEnv, keycloakUrl, signInUrls, uiUrl } from '../../../src/core/config/derive.js';
import { applyEnv, envToRecord, parseEnv, serializeEnv } from '../../../src/core/config/envfile.js';
import { mergeEnv } from '../../../src/core/config/merge.js';
import { KoonjConfigSchema, type KoonjConfigInput } from '../../../src/core/config/schema.js';
import { completeSecrets } from '../../../src/core/config/secrets.js';
import { realmPlaceholders, renderRealm, seededUsers, unresolvedRealmPlaceholders } from '../../../src/core/keycloak.js';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, '../../fixtures', name), 'utf8');
const template = parseEnv(fixture('env.example'));
const realmText = fixture('koonj-realm.json');

const scenarios: [string, Partial<KoonjConfigInput>][] = [
  ['laptop, defaults', {}],
  ['laptop, port 80 taken', { ports: { ui: 8080 } }],
  ['laptop with OpenObserve and SMTP', { observability: { enabled: true, rootEmail: 'ops@example.com' }, smtp: { host: 'smtp.example.com' } }],
  ['single server by IP', { host: '192.168.1.20', ports: { ui: 8080, keycloak: 8181 } }],
  ['single server by name, FUSE and SMB', { host: 'koonj.lan', fuse: { enabled: true, smb: true } }],
  ['single server over HTTPS', { host: 'koonj.lan', tls: { mode: 'redirect', certDir: '/srv/certs', hstsMaxAge: 300 } }],
  ['HTTP and HTTPS, private CA, internal TLS', { host: 'koonj.lan', ports: { ui: 8080, uiHttps: 8443 }, tls: { mode: 'both', certDir: '/srv/certs', caBundle: '/srv/ca.crt', internalDir: '/srv/internal' } }],
  ['laptop over HTTPS', { tls: { mode: 'both', certDir: '/srv/certs' } }],
  ['behind an existing proxy', { host: 'koonj.lan', publicUrls: { ui: 'https://koonj.example.com', keycloak: 'https://auth.example.com' } }],
];

function render(overrides: Partial<KoonjConfigInput>) {
  const config = KoonjConfigSchema.parse({ version: '1.2.3', dataDir: '/srv/koonj/data', ...overrides });
  const secrets = completeSecrets(config, {});
  const derived = deriveEnv(config, secrets);
  const text = serializeEnv(applyEnv(template, derived));
  return { config, secrets, derived, text, env: envToRecord(parseEnv(text)) };
}

describe.each(scenarios)('%s', (_name, overrides) => {
  const { config, derived, env } = render(overrides);

  it('round-trips every derived value through the .env file', () => {
    for (const [key, value] of Object.entries(derived)) expect(env[key], key).toBe(value);
  });

  it('only sets keys the release template documents', () => {
    const documented = new Set(Object.keys(envToRecord(template)));
    expect(Object.keys(derived).filter((key) => !documented.has(key))).toEqual([]);
  });

  it('keeps the URLs consistent with each other', () => {
    expect(env.KOONJ_PUBLIC_UI_URL).toBe(uiUrl(config));
    const origins = env.KOONJ_CORS_ALLOWED_ORIGINS?.split(',');
    expect(origins?.[0]).toBe(uiUrl(config));
    for (const url of signInUrls(config)) expect(origins).toContain(url);
    expect(env.KOONJ_KEYCLOAK_EXTERNAL_URL).toBe(keycloakUrl(config));
    expect(env.KOONJ_UI_PORT).toBe(String(config.ports.ui));
    expect(env.KOONJ_KEYCLOAK_PORT).toBe(String(config.ports.keycloak));
  });

  it('publishes only what other machines need, and never PostgreSQL', () => {
    const lan = !['localhost', '127.0.0.1'].includes(config.host);
    expect(env.KOONJ_UI_BIND).toBe(lan ? '0.0.0.0' : '127.0.0.1');
    expect(env.KOONJ_PG_BIND).toBe('127.0.0.1');
  });

  it('gives Keycloak a realm whose console redirects match the console URL', () => {
    expect(unresolvedRealmPlaceholders(realmText, env)).toEqual([]);
    const realm = JSON.parse(renderRealm(realmText, env)) as { clients: { clientId: string; redirectUris?: string[]; webOrigins?: string[] }[] };
    const ui = realm.clients.find((client) => client.clientId === 'koonj-ui');
    expect(ui?.redirectUris?.length).toBeGreaterThan(0);
    expect([...new Set(ui?.redirectUris)]).toEqual(signInUrls(config).map((url) => `${url}/*`));
    expect(renderRealm(realmText, env)).not.toMatch(/\$\{/);
  });
});

describe('realm template', () => {
  it('lists its placeholders with their defaults', () => {
    expect(realmPlaceholders(realmText)).toEqual([
      { name: 'KOONJ_PUBLIC_UI_URL', defaultValue: 'http://localhost:8080' },
      { name: 'KOONJ_PUBLIC_UI_HTTP_URL', defaultValue: '${KOONJ_PUBLIC_UI_URL:http://localhost:8080}' },
    ]);
  });

  it('falls back to the default like Keycloak does, and flags values nobody sets', () => {
    expect(renderRealm('"${A:x}" "${B}"', {})).toBe('"x" "${B}"');
    expect(renderRealm('"${A:x}"', { A: '' })).toBe('"x"');
    expect(renderRealm('"${A:${B:x}}/*"', {})).toBe('"x/*"');
    expect(renderRealm('"${A:${B:x}}/*"', { B: 'b' })).toBe('"b/*"');
    expect(unresolvedRealmPlaceholders('"${A:${B}}"', {})).toEqual(['B']);
    expect(unresolvedRealmPlaceholders('"${A:x}" "${B}"', {})).toEqual(['B']);
    expect(unresolvedRealmPlaceholders('"${B}"', { B: 'set' })).toEqual([]);
  });

  it('seeds the published accounts that installs replace', () => {
    expect(seededUsers(JSON.parse(realmText)).map((user) => user.username)).toEqual([
      'admin@appsthatmatter.uk',
      'operator@appsthatmatter.uk',
      'viewer@appsthatmatter.uk',
    ]);
  });
});

describe('upgrade merge with the real template', () => {
  it('keeps secrets, derived values and user changes; follows new defaults', () => {
    const { text, secrets } = render({ host: 'koonj.lan', ports: { ui: 8080 } });
    const base = envToRecord(template);
    // The user raised the log level by hand.
    const ours = applyEnv(parseEnv(text), { KOONJ_LOG_LEVEL: 'DEBUG' });
    // The next release adds a setting and changes the version.
    const theirs = applyEnv(template, { KOONJ_VERSION: '1.3.0', KOONJ_NEW_SETTING: 'on' });
    const merged = envToRecord(mergeEnv(base, ours, theirs).doc);

    expect(merged.KOONJ_DB_PASSWORD).toBe(secrets.dbPassword);
    expect(merged.KEYCLOAK_ADMIN_PASSWORD).toBe(secrets.keycloakAdminPassword);
    expect(merged.KOONJ_PUBLIC_UI_URL).toBe('http://koonj.lan:8080');
    expect(merged.KOONJ_LOG_LEVEL).toBe('DEBUG');
    expect(merged.KOONJ_NEW_SETTING).toBe('on');
  });
});
