import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { COMPOSE_FILES, composeLayout, deriveEnv } from '../config/derive.js';
import { applyEnv, serializeEnv, type EnvDocument } from '../config/envfile.js';
import type { KoonjConfig, Secrets } from '../config/schema.js';
import { KoonjError } from '../errors.js';
import { writeFileAtomic } from '../fs.js';
import { exists } from '../system/system.js';
import type { KoonjPaths } from '../state/paths.js';

const PREVIOUS = 'deployment.previous';

export function previousDeploymentDir(paths: KoonjPaths): string {
  return join(paths.home, PREVIOUS);
}

/**
 * Replaces deployment/ with a fresh copy of a release, carrying the current
 * .env across. The old directory is kept as deployment.previous until
 * {@link commitDeployment} or {@link rollbackDeployment}.
 */
export async function stageDeployment(paths: KoonjPaths, releaseDir: string): Promise<void> {
  const staging = join(paths.home, 'deployment.new');
  await rm(staging, { recursive: true, force: true });
  await cp(releaseDir, staging, { recursive: true, filter: (source) => !source.endsWith('.koonj-bundle') });
  if (await exists(paths.envFile)) await cp(paths.envFile, join(staging, '.env'));

  const previous = previousDeploymentDir(paths);
  await rm(previous, { recursive: true, force: true });
  if (await exists(paths.deploymentDir)) await rename(paths.deploymentDir, previous);
  await rename(staging, paths.deploymentDir);
}

/** Drops the previous deployment once the new one is known to work. */
export async function commitDeployment(paths: KoonjPaths): Promise<void> {
  await rm(previousDeploymentDir(paths), { recursive: true, force: true });
}

/** Puts the previous deployment (files and .env) back. Returns false if there is none. */
export async function rollbackDeployment(paths: KoonjPaths): Promise<boolean> {
  const previous = previousDeploymentDir(paths);
  if (!(await exists(previous))) return false;
  await rm(paths.deploymentDir, { recursive: true, force: true });
  await rename(previous, paths.deploymentDir);
  return true;
}

/** Writes the deployment .env: `base` with the derived values applied, readable only by the owner. */
export async function writeDeploymentEnv(
  paths: KoonjPaths,
  base: EnvDocument,
  config: KoonjConfig,
  secrets: Secrets,
  extra: Record<string, string> = {},
): Promise<EnvDocument> {
  const doc = applyEnv(base, { ...deriveEnv(config, secrets), ...extra });
  await writeEnvDocument(paths, doc);
  return doc;
}

export async function writeEnvDocument(paths: KoonjPaths, doc: EnvDocument): Promise<void> {
  await writeFileAtomic(paths.envFile, serializeEnv(doc), 0o600);
}

/** Releases before HTTPS support have no TLS overlays; say so instead of letting Compose report a missing file. */
export async function assertSupportsTls(directory: string, config: KoonjConfig): Promise<void> {
  const needed = composeLayout(config).files;
  for (const [file, setting] of [
    [COMPOSE_FILES.tls, 'tls.mode'],
    [COMPOSE_FILES.internalTls, 'tls.internalDir'],
    [COMPOSE_FILES.caBundle, 'tls.caBundle'],
  ] as const) {
    if (needed.includes(file) && !(await exists(join(directory, file)))) {
      throw new KoonjError(`Koonj ${config.version} does not support ${setting}.`, 'Use a newer Koonj release: `koonj upgrade`, or `koonj install --release <version>`.');
    }
  }
}

export async function ensureDataDir(config: KoonjConfig): Promise<void> {
  await mkdir(config.dataDir, { recursive: true });
}
