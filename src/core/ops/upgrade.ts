import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import { ensureBundle, fetchManifest } from '../bundle/fetch.js';
import type { Manifest } from '../bundle/manifest.js';
import { mergeEnv } from '../config/merge.js';
import { envToRecord, parseEnv } from '../config/envfile.js';
import { completeSecrets } from '../config/secrets.js';
import { KoonjError } from '../errors.js';
import { exists } from '../system/system.js';
import { writeState } from '../state/state.js';
import { task, type Emit } from '../tasks.js';
import { backup } from './backup.js';
import { composeFor, loadInstallation, type Deps } from './context.js';
import { commitDeployment, rollbackDeployment, stageDeployment, writeDeploymentEnv } from './deployment.js';
import { failures, runDoctor } from './doctor.js';
import { parseConfig, pullImages, resolveManifestLocation, startStack } from './install.js';

export interface UpgradeOptions {
  release?: string;
  manifest?: string;
  /** Skip the pre-upgrade backup. */
  skipBackup?: boolean;
  /** Re-apply the same version (e.g. to repair a deployment). */
  force?: boolean;
  /** Allow moving to an older version. */
  allowDowngrade?: boolean;
}

export type UpgradeResult =
  | { status: 'up-to-date'; version: string }
  | {
      status: 'upgraded';
      from: string;
      to: string;
      backupFile: string | null;
      keptCustomised: string[];
      added: string[];
      obsolete: string[];
    };

/** Thrown when the new release failed to start; `rollback()` restores the previous one. */
export class UpgradeFailedError extends KoonjError {
  constructor(
    message: string,
    readonly from: string,
    readonly to: string,
    readonly backupFile: string | null,
    readonly rollback: (emit: Emit) => Promise<void>,
    options?: ErrorOptions,
  ) {
    super(message, backupFile ? `Your data was backed up to ${backupFile}.` : 'No backup was taken (--no-backup).', options);
  }
}

/** Fetches the manifest of the release an upgrade would install. */
export async function targetManifest(options: UpgradeOptions, deps: Deps): Promise<{ manifest: Manifest; location: string }> {
  const location = resolveManifestLocation(options, deps);
  return { manifest: await fetchManifest(location, deps.fetchImpl), location };
}

/**
 * Moves the install to another release: backup → bundle → merged .env →
 * pull → restart. On a failed start the previous files and .env are kept in
 * deployment.previous so the caller can offer {@link UpgradeFailedError.rollback}.
 */
export async function upgrade(options: UpgradeOptions, deps: Deps, emit: Emit, target?: { manifest: Manifest; location: string }): Promise<UpgradeResult> {
  const install = await loadInstallation(deps);
  const from = install.state.version;
  const { manifest, location } = target ?? (await task(emit, 'manifest', 'Find the Koonj release', () => targetManifest(options, deps), (t) => `version ${t.manifest.version}`));
  const to = manifest.version;

  if (to === from && !options.force) return { status: 'up-to-date', version: from };
  const fromSemver = semver.coerce(from);
  const toSemver = semver.coerce(to);
  if (!options.allowDowngrade && fromSemver && toSemver && semver.lt(toSemver, fromSemver)) {
    throw new KoonjError(
      `${to} is older than the installed ${from}.`,
      'Downgrades can break the database schema. Restore a backup instead, or pass --allow-downgrade.',
    );
  }

  await task(emit, 'preflight', 'Check this machine', async () => {
    const failed = failures(await runDoctor(deps, { requirements: manifest.requirements }));
    if (failed.length > 0) throw new KoonjError(`This machine is not ready:\n${failed.map((check) => `  • ${check.message}`).join('\n')}`);
  });

  let backupFile: string | null = null;
  if (!options.skipBackup) {
    backupFile = (await backup(deps, emit, install)).file;
  }

  const releaseDir = deps.paths.release(to);
  await task(emit, 'bundle', 'Download the deployment bundle', () => ensureBundle(manifest, location, releaseDir, { fetchImpl: deps.fetchImpl }));

  const config = parseConfig({ ...install.config, version: to });
  const merge = await task(emit, 'configure', 'Update the configuration', async () => {
    const oldTemplatePath = join(deps.paths.release(from), '.env.example');
    const base = (await exists(oldTemplatePath)) ? envToRecord(parseEnv(await readFile(oldTemplatePath, 'utf8'))) : {};
    await stageDeployment(deps.paths, releaseDir);
    const theirs = parseEnv(await readFile(join(deps.paths.deploymentDir, '.env.example'), 'utf8'));
    const merged = mergeEnv(base, install.envDoc, theirs);
    await writeDeploymentEnv(deps.paths, merged.doc, config, completeSecrets(config, install.secrets));
    await composeFor(config, deps).validate();
    return merged;
  });

  const compose = composeFor(config, deps);
  const rollback = async (rollbackEmit: Emit) => {
    await task(rollbackEmit, 'rollback-files', `Restore the ${from} configuration`, async () => {
      if (!(await rollbackDeployment(deps.paths))) throw new KoonjError('The previous deployment files are gone; restore from a backup.');
    });
    await task(rollbackEmit, 'rollback-start', `Start Koonj ${from}`, (progress) => startStack(install.compose, progress));
  };

  try {
    await task(emit, 'pull', 'Download the container images', (progress) => pullImages(compose, progress), (n) => `${n} images`);
    await task(emit, 'start', `Start Koonj ${to}`, (progress) => startStack(compose, progress));
  } catch (error) {
    throw new UpgradeFailedError(
      `Koonj ${to} did not start: ${error instanceof Error ? error.message : String(error)}`,
      from,
      to,
      backupFile,
      rollback,
      { cause: error },
    );
  }

  await commitDeployment(deps.paths);
  await writeState(deps.paths.stateFile, { ...install.state, version: to, updatedAt: deps.now().toISOString(), config });
  return { status: 'upgraded', from, to, backupFile, keptCustomised: merge.keptCustomised, added: merge.added, obsolete: merge.obsolete };
}
