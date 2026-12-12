import type { KoonjConfig, Secrets } from './schema.js';

/** Compose files in the bundle, relative to the deployment directory. */
export const COMPOSE_FILES = {
  base: 'docker-compose.yml',
  observability: 'docker-compose.otel.yml',
  tls: 'docker-compose.tls.yml',
  internalTls: 'docker-compose.tls-internal.yml',
  caBundle: 'docker-compose.ca.yml',
} as const;

/** .env keys that hold secrets, mapped to their {@link Secrets} field. */
export const SECRET_ENV_KEYS = {
  KOONJ_DB_PASSWORD: 'dbPassword',
  KEYCLOAK_ADMIN_PASSWORD: 'keycloakAdminPassword',
  KEYCLOAK_DB_PASSWORD: 'keycloakDbPassword',
  KOONJ_RABBITMQ_PASSWORD: 'rabbitmqPassword',
  OPENOBSERVE_ROOT_PASSWORD: 'openobserveRootPassword',
  OPENOBSERVE_AUTHORIZATION: null,
  KOONJ_MAIL_PASSWORD: 'smtpPassword',
  KOONJ_SMB_PASSWORD: 'smbPassword',
} as const satisfies Record<string, keyof Secrets | null>;

export function isSecretKey(key: string): boolean {
  return key in SECRET_ENV_KEYS;
}

/**
 * A host path as Docker Desktop wants it in a bind mount. Windows paths get
 * forward slashes (`C:/Users/me/koonj`): Compose accepts them, and they avoid
 * backslash escaping in .env and YAML. Other paths are returned unchanged.
 */
export function dockerHostPath(path: string): string {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') ? path.replace(/\\/g, '/') : path;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopback(url: string): boolean {
  return LOOPBACK_HOSTS.has(new URL(url).hostname);
}

function origin(scheme: string, host: string, port: number): string {
  const defaultPort = scheme === 'https' ? 443 : 80;
  return port === defaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** Whether Koonj itself serves HTTPS (as opposed to a proxy in front of it). */
export function servesHttps(config: KoonjConfig): boolean {
  return config.tls.mode !== 'http';
}

/** Keycloak's own certificate and key, or null when it shares the console's. */
export function keycloakCertificate({ tls }: KoonjConfig): { cert: string; key: string } | null {
  return tls.keycloakCertFile && tls.keycloakKeyFile ? { cert: tls.keycloakCertFile, key: tls.keycloakKeyFile } : null;
}

/** The URL browsers use for the Koonj console. With HTTPS on, always the HTTPS one. */
export function uiUrl(config: KoonjConfig): string {
  if (servesHttps(config)) return config.publicUrls.ui ?? origin('https', config.host, config.ports.uiHttps);
  return config.publicUrls.ui ?? origin(config.scheme, config.host, config.ports.ui);
}

/**
 * The console over plain HTTP, when it is served next to HTTPS. Browsers only
 * allow sign-in over HTTP on localhost, so that is the one address worth giving Keycloak.
 */
function localHttpUrl(config: KoonjConfig): string | null {
  return config.tls.mode === 'both' ? origin('http', 'localhost', config.ports.ui) : null;
}

/** Every console URL people can sign in from; Keycloak must accept redirects to each. */
export function signInUrls(config: KoonjConfig): string[] {
  const local = localHttpUrl(config);
  return local ? [uiUrl(config), local] : [uiUrl(config)];
}

function corsOrigins(config: KoonjConfig): string[] {
  const origins = signInUrls(config);
  if (config.tls.mode === 'both') origins.splice(1, 0, origin('http', config.host, config.ports.ui));
  return [...new Set(origins)];
}

/**
 * The URL browsers and koonj-server both use for Keycloak, and so the issuer
 * in every token. Without HTTPS or an override this is always http://.
 */
export function keycloakUrl(config: KoonjConfig): string {
  if (servesHttps(config)) return config.publicUrls.keycloak ?? origin('https', config.host, config.ports.keycloakHttps);
  return config.publicUrls.keycloak ?? origin('http', config.host, config.ports.keycloak);
}

export function openobserveUrl(config: KoonjConfig): string {
  return `${origin('http', config.host, config.ports.openobserve)}/web`;
}

/**
 * Publish a port on every interface only when browsers on other machines
 * need it; a localhost install keeps everything on the loopback interface.
 */
function bindFor(url: string): string {
  return isLoopback(url) ? '127.0.0.1' : '0.0.0.0';
}

/**
 * The .env values that follow from the config and secrets. Keys not
 * returned here keep whatever the .env (or .env.example) already has.
 */
export function deriveEnv(config: KoonjConfig, secrets: Secrets): Record<string, string> {
  const ui = uiUrl(config);
  const keycloak = keycloakUrl(config);

  const env: Record<string, string> = {
    KOONJ_VERSION: config.version,

    KOONJ_DB_PASSWORD: secrets.dbPassword,
    KOONJ_PG_PORT: String(config.ports.postgres),
    KOONJ_PG_BIND: '127.0.0.1',

    KEYCLOAK_ADMIN_PASSWORD: secrets.keycloakAdminPassword,
    KEYCLOAK_DB_PASSWORD: secrets.keycloakDbPassword,
    KOONJ_KEYCLOAK_PORT: String(config.ports.keycloak),
    // Browsers use the HTTPS port when there is one; plain HTTP then stays on this machine, for the CLI.
    KOONJ_KEYCLOAK_BIND: servesHttps(config) ? '127.0.0.1' : bindFor(keycloak),
    KOONJ_KEYCLOAK_EXTERNAL_URL: keycloak,

    KOONJ_UI_PORT: String(config.ports.ui),
    KOONJ_UI_BIND: bindFor(ui),
    // Also substituted into the koonj-ui client's redirect URIs on Keycloak's first realm import.
    KOONJ_PUBLIC_UI_URL: ui,
    KOONJ_PUBLIC_UI_HTTP_URL: localHttpUrl(config) ?? '',
    KOONJ_CORS_ALLOWED_ORIGINS: corsOrigins(config).join(','),

    // Always written, so turning HTTPS off again leaves nothing behind that the console would act on.
    KOONJ_TLS_MODE: config.tls.mode,
    KOONJ_TLS_HSTS_MAX_AGE: String(config.tls.hstsMaxAge),

    KOONJ_RABBITMQ_PASSWORD: secrets.rabbitmqPassword,

    KOONJ_DATA_MOUNT: dockerHostPath(config.dataDir),
  };

  if (servesHttps(config)) {
    Object.assign(env, {
      KOONJ_UI_HTTPS_PORT: String(config.ports.uiHttps),
      KOONJ_TLS_CERT_DIR: dockerHostPath(config.tls.certDir ?? ''),
      KOONJ_TLS_CERT_FILE: config.tls.certFile,
      KOONJ_TLS_KEY_FILE: config.tls.keyFile,
      KOONJ_KEYCLOAK_HTTPS_PORT: String(config.ports.keycloakHttps),
      KOONJ_KEYCLOAK_HTTPS_BIND: bindFor(keycloak),
      KOONJ_KEYCLOAK_TLS_CERT_FILE: keycloakCertificate(config)?.cert ?? '',
      KOONJ_KEYCLOAK_TLS_KEY_FILE: keycloakCertificate(config)?.key ?? '',
    });
  }
  if (config.tls.caBundle) env.KOONJ_CA_BUNDLE_FILE = dockerHostPath(config.tls.caBundle);
  if (config.tls.internalDir) env.KOONJ_INTERNAL_TLS_DIR = dockerHostPath(config.tls.internalDir);

  if (config.observability.enabled) {
    const email = config.observability.rootEmail ?? '';
    const password = secrets.openobserveRootPassword ?? '';
    Object.assign(env, {
      OPENOBSERVE_ROOT_EMAIL: email,
      OPENOBSERVE_ROOT_PASSWORD: password,
      OPENOBSERVE_AUTHORIZATION: `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`,
      OPENOBSERVE_PORT: String(config.ports.openobserve),
      OPENOBSERVE_BIND: bindFor(openobserveUrl(config)),
      KOONJ_OPENOBSERVE_URL: openobserveUrl(config),
    });
  }

  if (config.smtp) {
    Object.assign(env, {
      KOONJ_MAIL_HOST: config.smtp.host,
      KOONJ_MAIL_PORT: String(config.smtp.port),
      KOONJ_MAIL_USERNAME: config.smtp.username ?? '',
      KOONJ_MAIL_PASSWORD: secrets.smtpPassword ?? '',
      KOONJ_MAIL_FROM: config.smtp.from ?? '',
      KOONJ_MAIL_TLS: config.smtp.tls,
    });
  }

  if (config.fuse.enabled) {
    // KOONJ_DATA_MOUNT doubles as the FUSE backing directory.
    env.KOONJ_FUSE_BACKING_DIR = dockerHostPath(config.dataDir);
    env.KOONJ_FUSE_MOUNT_POINT = dockerHostPath(config.fuse.mountPoint);
    if (config.fuse.smb) env.KOONJ_SMB_PASSWORD = secrets.smbPassword ?? '';
  }

  return env;
}

/** Reads the secrets back out of an existing .env, ignoring empty or placeholder values. */
export function secretsFromEnv(env: Record<string, string>): Partial<Secrets> {
  const secrets: Partial<Secrets> = {};
  for (const [key, field] of Object.entries(SECRET_ENV_KEYS)) {
    if (field === null) continue;
    const value = env[key];
    if (value && !value.startsWith('CHANGE_ME')) secrets[field] = value;
  }
  return secrets;
}

export interface ComposeLayout {
  files: string[];
  profiles: string[];
}

/** Which compose files and profiles make up the stack for this config. */
export function composeLayout(config: KoonjConfig): ComposeLayout {
  const files: string[] = [COMPOSE_FILES.base];
  if (config.observability.enabled) files.push(COMPOSE_FILES.observability);
  if (servesHttps(config)) files.push(COMPOSE_FILES.tls);
  if (config.tls.internalDir) files.push(COMPOSE_FILES.internalTls);
  if (config.tls.caBundle) files.push(COMPOSE_FILES.caBundle);
  const profiles: string[] = [];
  if (config.fuse.smb) profiles.push('smb');
  else if (config.fuse.enabled) profiles.push('fuse');
  return { files, profiles };
}
