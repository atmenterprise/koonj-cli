import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureBundle, locateRelease, releaseCandidates, type ReleaseLocation } from '../bundle/fetch.js';
import { isOci } from '../bundle/oci.js';
import { assertSupportedBundle } from '../compat.js';
import { keycloakUrl, secretsFromEnv, uiUrl } from '../config/derive.js';
import { applyEnv, envToRecord, parseEnv } from '../config/envfile.js';
import { KoonjConfigSchema, type KoonjConfig, type KoonjConfigInput } from '../config/schema.js';
import { completeSecrets, generateSecret } from '../config/secrets.js';
import { ComposeError, parseProgressLine, type Compose } from '../docker/compose.js';
import { diagnoseServiceLogs, failedContainers } from '../diagnose.js';
import { redact, registerEnvSecrets, registerSecret } from '../redact.js';
import { KoonjError } from '../errors.js';
import { seededUsers, unresolvedRealmPlaceholders } from '../keycloak.js';
import { writeFileAtomic } from '../fs.js';
import { readState, writeState } from '../state/state.js';
import { counter, task, type Emit } from '../tasks.js';
import { composeFor, keycloakAdminFor, projectName, readEnvDocument, type Deps } from './context.js';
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
  /** Seeded console users with their new passwords; empty when none needed replacing. */
  users: UserCredential[];
  /** Owner-only file holding `users`, so they are never lost or printed into CI logs. */
  credentialsFile: string | null;
  keycloakAdminUser: string;
  warnings: string[];
}

export function credentialsPath(deps: Deps): string {
  return join(deps.paths.home, 'initial-credentials.txt');
}

async function writeCredentials(deps: Deps, users: readonly UserCredential[]): Promise<string> {
  const file = credentialsPath(deps);
  const lines = [
    '# Koonj console accounts created by `koonj install`.',
    `# Written ${deps.now().toISOString()}. Move these into a password manager, then delete this file.`,
    ...users.map((user) => `${user.username}\t${user.password}`),
  ];
  await writeFileAtomic(file, `${lines.join('\n')}\n`, 0o600);
  return file;
}

/**
 * Data volumes under this project name, but no .env, mean another install
 * (e.g. the assembly run by hand) made them with passwords we do not know.
 * New secrets would be rejected after minutes of waiting, so stop up front.
 */
async function refuseForeignVolumes(deps: Deps): Promise<void> {
  if (await readEnvDocument(deps.paths.envFile)) return;
  const name = projectName(deps.env);
  const result = await deps.runners.run('docker', ['volume', 'ls', '--quiet', '--filter', `label=com.docker.compose.project=${name}`]);
  const volumes = result.exitCode === 0 ? result.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  if (volumes.length === 0) return;
  throw new KoonjError(
    `Docker already has Koonj data from another installation (${volumes.join(', ')}), and its passwords are not known here.`,
    `To keep that data, put its .env at ${deps.paths.envFile} and run the install again. ` +
      `To install separately, set KOONJ_PROJECT_NAME (e.g. KOONJ_PROJECT_NAME=koonj2). ` +
      `To discard it: docker volume rm ${volumes.join(' ')}`,
  );
}

/** Keycloak imports the realm once, on first start; a missing value would be baked in for good. */
async function checkRealm(deploymentDir: string, envFile: string): Promise<void> {
  const text = await readFile(join(deploymentDir, 'keycloak', 'koonj-realm.json'), 'utf8').catch(() => null);
  if (text === null) return;
  const env = envToRecord((await readEnvDocument(envFile)) ?? parseEnv(''));
  const missing = unresolvedRealmPlaceholders(text, env);
  if (missing.length > 0) {
    throw new KoonjError(
      `The Keycloak realm needs ${missing.join(', ')}, which the configuration does not set.`,
      'This release needs a newer koonj CLI. Update it and run the install again.',
    );
  }
}

/** Finds the release to install or upgrade to, and checks this CLI supports it. */
export async function findRelease(options: { release?: string; manifest?: string }, deps: Deps): Promise<ReleaseLocation> {
  const found = await locateRelease(releaseCandidates(options, deps.env), deps.fetchImpl);
  assertSupportedBundle(found.manifest.version, deps.env);
  return found;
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
  try {
    await compose.up({ waitTimeoutSeconds: START_TIMEOUT_SECONDS }, (line) => {
      const parsed = parseProgressLine(line);
      if (parsed?.kind === 'container' && ['Healthy', 'Running', 'Exited'].includes(parsed.status)) ready(parsed.name);
    });
  } catch (error) {
    throw await explainStartFailure(compose, error);
  }
}

/**
 * The lines worth showing from a failing service's log: its errors when it
 * printed any (skipping stack frames), otherwise the last few lines. Long
 * lines are shortened so the terminal is not flooded.
 */
export function relevantLogLines(lines: readonly string[], max = 8): string[] {
  const shorten = (line: string) => (line.length > 200 ? `${line.slice(0, 199)}…` : line);
  const errors = lines.filter((line) => /\b(ERROR|FATAL|SEVERE|Exception|Caused by|error:)/.test(line) && !/^\s+at\s/.test(line));
  return (errors.length > 0 ? errors : lines.filter((line) => !/^\s+at\s/.test(line))).slice(-max).map(shorten);
}

const UNHEALTHY_STATES = new Set(['exited', 'dead', 'restarting', 'created']);

/**
 * When `up --wait` fails without a recognised cause, finds the services that
 * did not become healthy and attaches their last log lines (redacted) plus a
 * hint for the common causes: memory, stale passwords, unreachable peers.
 */
export async function explainStartFailure(compose: Compose, error: unknown): Promise<unknown> {
  // Port clashes, a stopped daemon, pull failures… already have a specific explanation.
  if (!(error instanceof ComposeError) || error.hint !== undefined) return error;
  const containers = await compose.ps().catch(() => []);
  const named = new Set(failedContainers(error.output));
  const failing = containers.filter(
    (c) => named.has(c.container) || c.health === 'unhealthy' || c.health === 'starting' || UNHEALTHY_STATES.has(c.state),
  );
  if (failing.length === 0) return error;

  // A dependency failing makes its dependants fail too; report the root cause first.
  const first = failing.find((c) => named.has(c.container)) ?? failing[0]!;
  const all = await compose.tail(first.service, 80);
  const logs = all.join('\n');
  const lines = relevantLogLines(all);
  const stillStarting = first.health === 'starting';
  const hint =
    diagnoseServiceLogs(first.service, logs, first.exitCode) ??
    (stillStarting
      ? `${first.service} was still starting when the wait timed out. On a slow machine run \`koonj start\` again; it continues where it left off.`
      : `See the full log with \`koonj logs ${first.service}\`.`);
  const others = failing.filter((c) => c !== first).map((c) => c.service);
  const message =
    `${first.service} ${stillStarting ? 'did not become healthy in time' : first.health === 'unhealthy' ? 'is unhealthy' : `stopped (exit code ${first.exitCode})`}.` +
    (others.length > 0 ? ` Also affected: ${others.join(', ')}.` : '');
  return new KoonjError(message, hint, {
    cause: error,
    details: lines.length > 0 ? [`From the ${first.service} log:`, ...lines.map((line) => `  ${redact(line)}`)] : [],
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

  const { manifest, location }: ReleaseLocation = await task(emit, 'manifest', 'Find the Koonj release', () => findRelease(options, deps), (found) =>
    `version ${found.manifest.version}${isOci(found.location) ? ', from the Docker Hub mirror' : ''}`,
  );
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
    await refuseForeignVolumes(deps);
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
    if (previous) registerEnvSecrets(envToRecord(previous));
    const base = previous ? applyEnv(template, envToRecord(previous)) : template;
    const secrets = completeSecrets(config, {
      ...(previous ? secretsFromEnv(envToRecord(previous)) : {}),
      ...(options.smtpPassword !== undefined && { smtpPassword: options.smtpPassword }),
    });
    for (const value of Object.values(secrets)) registerSecret(value);
    await writeDeploymentEnv(paths, base, config, secrets);
    await ensureDataDir(config);
    const compose = composeFor(config, deps);
    await compose.validate();
    await checkRealm(paths.deploymentDir, paths.envFile);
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
      registerSecret(secret);
      const doc = (await readEnvDocument(paths.envFile)) ?? parseEnv('');
      await writeEnvDocument(paths, applyEnv(doc, { KOONJ_AGENT_CLIENT_SECRET: secret }));
      await compose.up({ waitTimeoutSeconds: START_TIMEOUT_SECONDS });
    });
  }

  const credentialsFile = users.length > 0 ? await writeCredentials(deps, users) : null;

  const now = deps.now().toISOString();
  await writeState(paths.stateFile, { schemaVersion: 1, version: manifest.version, installedAt: now, updatedAt: now, config });

  return {
    config,
    version: manifest.version,
    uiUrl: uiUrl(config),
    keycloakUrl: keycloakUrl(config),
    users,
    credentialsFile,
    keycloakAdminUser: env.KEYCLOAK_ADMIN || 'admin',
    warnings,
  };
}
