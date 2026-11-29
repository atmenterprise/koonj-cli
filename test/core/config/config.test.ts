import { describe, expect, it } from 'vitest';
import {
  composeLayout,
  deriveEnv,
  keycloakUrl,
  secretsFromEnv,
  uiUrl,
} from '../../../src/core/config/derive.js';
import { KoonjConfigSchema, type KoonjConfigInput, type Secrets } from '../../../src/core/config/schema.js';
import { completeSecrets, generateSecret } from '../../../src/core/config/secrets.js';

const base: KoonjConfigInput = { version: '1.2.3', dataDir: '/srv/koonj/data' };
const parse = (overrides: Partial<KoonjConfigInput> = {}) => KoonjConfigSchema.parse({ ...base, ...overrides });

const secrets: Secrets = {
  dbPassword: 'db-password-123',
  keycloakAdminPassword: 'kc-admin-password',
  keycloakDbPassword: 'kc-db-password-1',
  rabbitmqPassword: 'rabbit-password-1',
  openobserveRootPassword: 'oo-password-1234',
};

describe('KoonjConfigSchema', () => {
  it('fills in defaults for a minimal config', () => {
    expect(parse()).toEqual({
      version: '1.2.3',
      scheme: 'http',
      host: 'localhost',
      ports: { ui: 80, keycloak: 8180, postgres: 5432, openobserve: 5080 },
      publicUrls: {},
      dataDir: '/srv/koonj/data',
      observability: { enabled: false },
      fuse: { enabled: false, smb: false, mountPoint: '/srv/koonj/share' },
    });
  });

  it.each<[string, Partial<KoonjConfigInput>, string]>([
    ['a relative data directory', { dataDir: './data' }, 'dataDir'],
    ['a host with a scheme', { host: 'http://koonj' }, 'host'],
    ['observability without an email', { observability: { enabled: true } }, 'observability.rootEmail'],
    ['SMB without FUSE', { fuse: { smb: true } }, 'fuse.smb'],
    ['two services on one port', { ports: { ui: 8180 } }, 'ports.keycloak'],
    ['a public URL with a path', { publicUrls: { ui: 'https://example.com/koonj' } }, 'publicUrls.ui'],
  ])('rejects %s', (_name, overrides, path) => {
    const result = KoonjConfigSchema.safeParse({ ...base, ...overrides });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });
});

describe('URLs', () => {
  it('omits default ports', () => {
    expect(uiUrl(parse())).toBe('http://localhost');
    expect(uiUrl(parse({ scheme: 'https', ports: { ui: 443 } }))).toBe('https://localhost');
    expect(uiUrl(parse({ ports: { ui: 8080 } }))).toBe('http://localhost:8080');
  });

  it('always reaches Keycloak over http unless overridden', () => {
    expect(keycloakUrl(parse({ scheme: 'https', host: 'koonj.lan' }))).toBe('http://koonj.lan:8180');
    expect(keycloakUrl(parse({ publicUrls: { keycloak: 'https://auth.example.com/' } }))).toBe('https://auth.example.com');
  });
});

describe('deriveEnv', () => {
  it('keeps a localhost install on the loopback interface', () => {
    const env = deriveEnv(parse(), secrets);
    expect(env).toMatchObject({
      KOONJ_VERSION: '1.2.3',
      KOONJ_UI_BIND: '127.0.0.1',
      KOONJ_KEYCLOAK_BIND: '127.0.0.1',
      KOONJ_PG_BIND: '127.0.0.1',
      KOONJ_PUBLIC_UI_URL: 'http://localhost',
      KOONJ_CORS_ALLOWED_ORIGINS: 'http://localhost',
      KOONJ_KEYCLOAK_EXTERNAL_URL: 'http://localhost:8180',
      KOONJ_DATA_MOUNT: '/srv/koonj/data',
      KOONJ_DB_PASSWORD: secrets.dbPassword,
    });
    expect(env).not.toHaveProperty('OPENOBSERVE_AUTHORIZATION');
    expect(env).not.toHaveProperty('KOONJ_MAIL_HOST');
  });

  it('publishes the UI and Keycloak for a LAN host, but never PostgreSQL', () => {
    const env = deriveEnv(parse({ host: '10.0.0.5' }), secrets);
    expect(env.KOONJ_UI_BIND).toBe('0.0.0.0');
    expect(env.KOONJ_KEYCLOAK_BIND).toBe('0.0.0.0');
    expect(env.KOONJ_PG_BIND).toBe('127.0.0.1');
    expect(env.KOONJ_KEYCLOAK_EXTERNAL_URL).toBe('http://10.0.0.5:8180');
  });

  it('derives the OpenObserve Basic auth header from the root credentials', () => {
    const env = deriveEnv(parse({ observability: { enabled: true, rootEmail: 'ops@example.com' } }), secrets);
    expect(env.OPENOBSERVE_AUTHORIZATION).toBe(
      `Basic ${Buffer.from('ops@example.com:oo-password-1234').toString('base64')}`,
    );
    expect(env.KOONJ_OPENOBSERVE_URL).toBe('http://localhost:5080/web');
  });

  it('sets SMTP and FUSE values only when configured', () => {
    const env = deriveEnv(
      parse({ smtp: { host: 'smtp.example.com' }, fuse: { enabled: true, smb: true } }),
      { ...secrets, smbPassword: 'smb-password-123' },
    );
    expect(env).toMatchObject({
      KOONJ_MAIL_HOST: 'smtp.example.com',
      KOONJ_MAIL_PORT: '587',
      KOONJ_MAIL_TLS: 'STARTTLS',
      KOONJ_FUSE_BACKING_DIR: '/srv/koonj/data',
      KOONJ_FUSE_MOUNT_POINT: '/srv/koonj/share',
      KOONJ_SMB_PASSWORD: 'smb-password-123',
    });
  });
});

describe('composeLayout', () => {
  it('adds the OTEL overlay and the right profile', () => {
    expect(composeLayout(parse())).toEqual({ files: ['docker-compose.yml'], profiles: [] });
    expect(composeLayout(parse({ observability: { enabled: true, rootEmail: 'a@b.co' }, fuse: { enabled: true } }))).toEqual({
      files: ['docker-compose.yml', 'docker-compose.otel.yml'],
      profiles: ['fuse'],
    });
    expect(composeLayout(parse({ fuse: { enabled: true, smb: true } })).profiles).toEqual(['smb']);
  });
});

describe('secrets', () => {
  it('generates URL-safe secrets', () => {
    expect(generateSecret()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('never replaces an existing secret and only adds the optional ones that are needed', () => {
    const minimal = completeSecrets(parse(), { dbPassword: 'keep-me-please' });
    expect(minimal.dbPassword).toBe('keep-me-please');
    expect(minimal).not.toHaveProperty('openobserveRootPassword');
    expect(minimal).not.toHaveProperty('smbPassword');

    const full = completeSecrets(parse({ observability: { enabled: true, rootEmail: 'a@b.co' }, fuse: { enabled: true, smb: true } }));
    expect(full.openobserveRootPassword).toBeDefined();
    expect(full.smbPassword).toBeDefined();
  });

  it('reads secrets back from an .env, skipping placeholders', () => {
    expect(
      secretsFromEnv({
        KOONJ_DB_PASSWORD: 'real-password-1',
        KEYCLOAK_ADMIN_PASSWORD: 'CHANGE_ME_keycloak_admin',
        KOONJ_RABBITMQ_PASSWORD: '',
        OPENOBSERVE_AUTHORIZATION: 'Basic xyz',
      }),
    ).toEqual({ dbPassword: 'real-password-1' });
  });

  it('round-trips through deriveEnv', () => {
    const config = parse({ observability: { enabled: true, rootEmail: 'a@b.co' } });
    expect(secretsFromEnv(deriveEnv(config, secrets))).toEqual(secrets);
  });
});
