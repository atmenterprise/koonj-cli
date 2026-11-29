import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureBundle, fetchManifest, manifestUrl, releasesBaseUrl } from '../bundle/fetch.js';
import type { Manifest } from '../bundle/manifest.js';
import { keycloakUrl, secretsFromEnv, uiUrl } from '../config/derive.js';
import { applyEnv, envToRecord, parseEnv } from '../config/envfile.js';
import { KoonjConfigSchema, type KoonjConfig, type KoonjConfigInput } from '../config/schema.js';
import { completeSecrets, generateSecret } from '../config/secrets.js';
import { parseProgressLine, type Compose } from '../docker/compose.js';
import { KoonjError } from '../errors.js';
import { seededUsers } from '../keycloak.js';
import { readState, writeState } from '../state/state.js';
import { counter, task, type Emit } from '../tasks.js';
import { composeFor, keycloakAdminFor, readEnvDocument, type Deps } from './context.js';
import { commitDeployment, ensureDataDir, stageDeployment, writeDeploymentEnv, writeEnvDocument } from './deployment.js';
import { failures, runDoctor } from './doctor.js';

/** How long `up --wait` may take. Keycloak's first start (realm import) is the slow part. */
export const START_TIMEOUT_SECONDS = 600;

export type InstallConfigInput = Omit<KoonjConfigInput, 'version'>;

export interface InstallOptions {
  config: InstallConfigInput;
  /** Release version, or 'latest'. */
  release?: string;
  /** Manifest URL or path, overriding the release lookup (mirrors, local testing). */
  manifest?: string;
  /** Kept out of `config` because it is a secret: it goes only into .env. */
  smtpPassword?: string;
}

export interface UserCredential {
  username: string;
  password: string;
}

export interface InstallResult {
  config: KoonjConfig;
  version: string;
  uiUrl: string;
  keycloakUrl: string;
  /** Seeded console users with their new passwords; empty when they could not be rotated. */
  users: UserCredential[];
  keycloakAdminUser: string;
  warnings: string[];
}

export function resolveManifestLocation(options: { release?: string; manifest?: string }, deps: Deps): string {
  return options.manifest ?? manifestUrl(options.release ?? 'latest', releasesBaseUrl(deps.env));
}

/** Validates an install config, turning schema errors into a readable KoonjError. */
export function parseConfig(input: KoonjConfigInput): KoonjConfig {
  const result = KoonjConfigSchema.safeParse(input);
  if (!result.success) throw new KoonjError(`The configuration is invalid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Pulls every image, reporting n/total as each one finishes. */
export async function pullImages(compose: Compose, progress: (detail: string, fraction?: number) => void): Promise<number> {
  const images = await compose.images();
  const pulled = counter(images.length, progress, 'images');
  await compose.pull((line) => {
    const parsed = parseProgressLine(line);
    if (parsed && (parsed.kind === 'image' || parsed.kind === 'service') && ['Pulled', 'Skipped'].includes(parsed.status)) {
      pulled(parsed.name);
    }
  });
  return images.length;
}

/** Starts the stack and waits for health, reporting containers as they become ready. */
export async function startStack(compose: Compose, progress: (detail: string, fraction?: number) => void): Promise<void> {
  const total = (await compose.services()).length;
  const ready = counter(total, progress, 'services ready');
  await compose.up({ waitTimeoutSeconds: START_TIMEOUT_SECONDS }, (line) => {
    const parsed = parseProgressLine(line);
    if (parsed?.kind === 'container' && ['Healthy', 'Running', 'Exited'].includes(parsed.status)) ready(parsed.name);
  });
}

/**
 * Downloads, configures and starts Koonj:
 * manifest → preflight → bundle → deployment + .env → pull → start → Keycloak setup → state.
 * Safe to re-run after a failure: secrets already written to .env are reused.
 */
export async function install(options: InstallOptions, deps: Deps, emit: Emit): Promise<InstallResult> {
  const { paths } = deps;
  const existing = await readState(paths.stateFile);
  if (existing) {
    throw new KoonjError(
      `Koonj ${existing.version} is already installed in ${paths.home}.`,
      'Use `koonj upgrade` to change version or `koonj config set` to change settings.',
    );
  }
  const warnings: string[] = [];
  const location = resolveManifestLocation(options, deps);

  const manifest: Manifest = await task(emit, 'manifest', 'Find the Koonj release', () => fetchManifest(location, deps.fetchImpl), (m) => `version ${m.version}`);
  const config = parseConfig({ ...options.config, version: manifest.version });

  await task(emit, 'preflight', 'Check this machine', async () => {
    const checks = await runDoctor(deps, { config, requirements: manifest.requirements });
    const failed = failures(checks);
    if (failed.length > 0) {
      throw new KoonjError(
        `This machine is not ready:\n${failed.map((check) => `  • ${check.message}${check.hint ? `\n    ${check.hint}` : ''}`).join('\n')}`,
      );
    }
    for (const check of checks) if (check.status === 'warn') warnings.push(check.message);
  });

  const releaseDir = paths.release(manifest.version);
  await task(
    emit,
    'bundle',
    'Download the deployment bundle',
    (progress) =>
      ensureBundle(manifest, location, releaseDir, {
        fetchImpl: deps.fetchImpl,
        onProgress: ({ receivedBytes, totalBytes }) =>
          progress(`${Math.round(receivedBytes / 1024)} KB`, totalBytes ? receivedBytes / totalBytes : undefined),
      }),
    ({ source }) => ({ cached: 'already downloaded', local: 'verified local bundle', downloaded: 'downloaded and verified' })[source],
  );

  const compose = await task(emit, 'configure', 'Write the configuration', async () => {
    await stageDeployment(paths, releaseDir);
    await commitDeployment(paths);
    const template = parseEnv(await readFile(join(paths.deploymentDir, '.env.example'), 'utf8'));
    // A previous, unfinished install left secrets that the database volumes may already use.
    const previous = await readEnvDocument(paths.envFile);
    const base = previous ? applyEnv(template, envToRecord(previous)) : template;
    const secrets = completeSecrets(config, {
      ...(previous ? secretsFromEnv(envToRecord(previous)) : {}),
      ...(options.smtpPassword !== undefined && { smtpPassword: options.smtpPassword }),
    });
    await writeDeploymentEnv(paths, base, config, secrets);
    await ensureDataDir(config);
    const compose = composeFor(config, deps);
    await compose.validate();
    return compose;
  });

  const core = compose.withProfiles([]);
  await task(emit, 'pull', 'Download the container images', (progress) => pullImages(compose, progress), (n) => `${n} images`);
  await task(emit, 'start', 'Start Koonj', (progress) => startStack(core, progress));

  const env = envToRecord((await readEnvDocument(paths.envFile)) ?? parseEnv(''));
  const admin = keycloakAdminFor(config, env, deps);
  const users = await task(
    emit,
    'users',
    'Secure the sign-in accounts',
    async () => {
      await admin.setConsoleUrl(uiUrl(config));
      const realm: unknown = JSON.parse(await readFile(join(paths.deploymentDir, 'keycloak', 'koonj-realm.json'), 'utf8'));
      const rotated: UserCredential[] = [];
      // Only accounts still on their published default password; never touch one a person has changed.
      for (const seeded of seededUsers(realm)) {
        if (!(await admin.acceptsPassword(seeded.username, seeded.password))) continue;
        const password = generateSecret(15);
        if (await admin.setPassword(seeded.username, password)) rotated.push({ username: seeded.username, password });
      }
      return rotated;
    },
    (rotated) => (rotated.length > 0 ? `${rotated.length} default passwords replaced` : 'no default passwords in use'),
  );

  if (config.fuse.enabled) {
    await task(emit, 'gateway', 'Start the FUSE gateway', async () => {
      const secret = await admin.agentClientSecret();
      const doc = (await readEnvDocument(paths.envFile)) ?? parseEnv('');
      await writeEnvDocument(paths, applyEnv(doc, { KOONJ_AGENT_CLIENT_SECRET: secret }));
      await compose.up({ waitTimeoutSeconds: START_TIMEOUT_SECONDS });
    });
  }

  const now = deps.now().toISOString();
  await writeState(paths.stateFile, { schemaVersion: 1, version: manifest.version, installedAt: now, updatedAt: now, config });

  return {
    config,
    version: manifest.version,
    uiUrl: uiUrl(config),
    keycloakUrl: keycloakUrl(config),
    users,
    keycloakAdminUser: env.KEYCLOAK_ADMIN || 'admin',
    warnings,
  };
}
