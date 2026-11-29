import { randomBytes } from 'node:crypto';
import type { KoonjConfig, Secrets } from './schema.js';

/**
 * A random secret of URL- and shell-safe characters (base64url), so it can
 * go unquoted into .env, JDBC URLs and Basic auth headers.
 */
export function generateSecret(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Fills in any secret the config needs that `existing` does not already
 * have. Existing secrets are never replaced: PostgreSQL, Keycloak and
 * RabbitMQ only read them when their volumes are first created, so
 * changing one later would lock the services out of their own data.
 */
export function completeSecrets(config: KoonjConfig, existing: Partial<Secrets> = {}): Secrets {
  const secrets: Secrets = {
    dbPassword: existing.dbPassword ?? generateSecret(),
    keycloakAdminPassword: existing.keycloakAdminPassword ?? generateSecret(),
    keycloakDbPassword: existing.keycloakDbPassword ?? generateSecret(),
    rabbitmqPassword: existing.rabbitmqPassword ?? generateSecret(),
  };
  const openobserve = existing.openobserveRootPassword ?? (config.observability.enabled ? generateSecret() : undefined);
  if (openobserve !== undefined) secrets.openobserveRootPassword = openobserve;
  const smb = existing.smbPassword ?? (config.fuse.smb ? generateSecret() : undefined);
  if (smb !== undefined) secrets.smbPassword = smb;
  if (existing.smtpPassword !== undefined) secrets.smtpPassword = existing.smtpPassword;
  return secrets;
}
