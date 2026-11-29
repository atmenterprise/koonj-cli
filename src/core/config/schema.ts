import { isAbsolute } from 'node:path';
import { z } from 'zod';

/**
 * The handful of choices a user makes when installing Koonj. Everything
 * else in the bundle's .env.example keeps its default, and values that
 * must agree with each other (CORS origin, public URLs, bind addresses)
 * are derived from these in derive.ts rather than asked for separately.
 *
 * Persisted in koonj.json. Secrets are deliberately not part of it — they
 * live only in the deployment's .env (mode 0600).
 */

const Port = z.number().int().min(1).max(65_535);

const Hostname = z
  .string()
  .trim()
  .min(1)
  .regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\d{1,3}(?:\.\d{1,3}){3}$/, {
    message: 'Enter a hostname or IPv4 address, without a scheme or port',
  });

const AbsolutePath = z.string().trim().min(1).refine(isAbsolute, { message: 'Must be an absolute path' });

/** A public origin such as https://koonj.example.com, without a path or trailing slash. */
const Origin = z
  .url({ protocol: /^https?$/ })
  .transform((value) => value.replace(/\/+$/, ''))
  .refine((value) => new URL(value).pathname === '/' && !/[?#]/.test(value), {
    message: 'Use an origin such as https://koonj.example.com, without a path',
  });

export const SMTP_TLS_MODES = ['STARTTLS', 'SSL', 'NONE'] as const;

export const KoonjConfigSchema = z
  .object({
    /** Koonj release, matching a manifest `version` and the image tags. */
    version: z.string().min(1),
    scheme: z.enum(['http', 'https']).default('http'),
    /** Name or address browsers use to reach this machine. */
    host: Hostname.default('localhost'),
    ports: z
      .object({
        ui: Port.default(80),
        keycloak: Port.default(8180),
        postgres: Port.default(5432),
        openobserve: Port.default(5080),
      })
      .prefault({}),
    /**
     * Overrides for when a reverse proxy publishes Koonj under different
     * URLs than scheme://host:port (for example TLS on :443).
     */
    publicUrls: z.object({ ui: Origin.optional(), keycloak: Origin.optional() }).prefault({}),
    /** Host directory mounted into koonj-server (and the FUSE backing directory). */
    dataDir: AbsolutePath,
    observability: z
      .object({
        enabled: z.boolean().default(false),
        rootEmail: z.email().optional(),
      })
      .prefault({}),
    smtp: z
      .object({
        host: z.string().trim().min(1),
        port: Port.default(587),
        username: z.string().optional(),
        from: z.email().optional(),
        tls: z.enum(SMTP_TLS_MODES).default('STARTTLS'),
      })
      .optional(),
    /** FUSE and SMB gateways. Linux hosts only. */
    fuse: z
      .object({
        enabled: z.boolean().default(false),
        smb: z.boolean().default(false),
        mountPoint: AbsolutePath.default('/srv/koonj/share'),
      })
      .prefault({}),
  })
  .superRefine((config, ctx) => {
    if (config.observability.enabled && !config.observability.rootEmail) {
      ctx.addIssue({
        code: 'custom',
        path: ['observability', 'rootEmail'],
        message: 'An OpenObserve admin email is required when observability is enabled',
      });
    }
    if (config.fuse.smb && !config.fuse.enabled) {
      ctx.addIssue({ code: 'custom', path: ['fuse', 'smb'], message: 'The SMB gateway needs the FUSE gateway enabled' });
    }
    // Report a clash on both ports, so whichever one the user is editing shows it.
    const ports = Object.entries(config.ports);
    for (const [name, port] of ports) {
      const other = ports.find(([otherName, otherPort]) => otherName !== name && otherPort === port);
      if (other) ctx.addIssue({ code: 'custom', path: ['ports', name], message: `Port ${port} is already used for ${other[0]}` });
    }
  });

/** Parsed config, with every default filled in. */
export type KoonjConfig = z.output<typeof KoonjConfigSchema>;
/** Config as written by a user or a wizard: defaults may be omitted. */
export type KoonjConfigInput = z.input<typeof KoonjConfigSchema>;

export const SecretsSchema = z.object({
  dbPassword: z.string().min(12),
  keycloakAdminPassword: z.string().min(12),
  keycloakDbPassword: z.string().min(12),
  rabbitmqPassword: z.string().min(12),
  openobserveRootPassword: z.string().min(12).optional(),
  smtpPassword: z.string().optional(),
  smbPassword: z.string().min(12).optional(),
});

export type Secrets = z.infer<typeof SecretsSchema>;
