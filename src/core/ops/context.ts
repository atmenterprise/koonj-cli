import { readFile } from 'node:fs/promises';
import type { FetchLike } from '../bundle/fetch.js';
import { composeLayout, secretsFromEnv, servesHttps } from '../config/derive.js';
import { envToRecord, parseEnv, type EnvDocument } from '../config/envfile.js';
import type { KoonjConfig, Secrets } from '../config/schema.js';
import { Compose } from '../docker/compose.js';
import { KoonjError } from '../errors.js';
import { isNodeError } from '../fs.js';
import { KeycloakAdmin } from '../keycloak.js';
import { registerEnvSecrets } from '../redact.js';
import { defaultRunners, type Runners } from '../exec.js';
import { koonjPaths, type KoonjPaths } from '../state/paths.js';
import { readState, type KoonjState } from '../state/state.js';

/** Everything an operation needs from the outside world, injectable for tests. */
export interface Deps {
  runners: Runners;
  fetchImpl: FetchLike;
  paths: KoonjPaths;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  now: () => Date;
}

export function defaultDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    runners: defaultRunners,
    fetchImpl: fetch,
    paths: koonjPaths(),
    platform: process.platform,
    env: process.env,
    now: () => new Date(),
    ...overrides,
  };
}

/** Compose project name. KOONJ_PROJECT_NAME allows several installs side by side. */
export function projectName(env: NodeJS.ProcessEnv): string {
  return env.KOONJ_PROJECT_NAME?.trim() || 'koonj';
}

export function composeFor(config: KoonjConfig, deps: Deps): Compose {
  const { files, profiles } = composeLayout(config);
  const portSettings: Record<number, string> = {
    [config.ports.ui]: 'ports.ui',
    [config.ports.keycloak]: 'ports.keycloak',
    [config.ports.postgres]: 'ports.postgres',
    ...(servesHttps(config) && { [config.ports.uiHttps]: 'ports.uiHttps', [config.ports.keycloakHttps]: 'ports.keycloakHttps' }),
    ...(config.observability.enabled && { [config.ports.openobserve]: 'ports.openobserve' }),
  };
  return new Compose(
    {
      directory: deps.paths.deploymentDir,
      name: projectName(deps.env),
      files,
      profiles,
      envFile: deps.paths.envFile,
      diagnoseContext: { portSettings, platform: deps.platform },
    },
    deps.runners,
  );
}

/** The deployment's .env, or null when there is none yet. */
export async function readEnvDocument(path: string): Promise<EnvDocument | null> {
  try {
    return parseEnv(await readFile(path, 'utf8'));
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

export interface Installation {
  state: KoonjState;
  config: KoonjConfig;
  envDoc: EnvDocument;
  env: Record<string, string>;
  secrets: Partial<Secrets>;
  compose: Compose;
}

export function notInstalled(): KoonjError {
  return new KoonjError('Koonj is not installed here yet.', 'Run `koonj install` first.');
}

export async function loadInstallation(deps: Deps): Promise<Installation> {
  const state = await readState(deps.paths.stateFile);
  if (!state) throw notInstalled();
  const envDoc = await readEnvDocument(deps.paths.envFile);
  if (!envDoc) {
    throw new KoonjError(`${deps.paths.envFile} is missing.`, 'Restore it from a backup, or run `koonj uninstall` and install again.');
  }
  const env = envToRecord(envDoc);
  registerEnvSecrets(env);
  return { state, config: state.config, envDoc, env, secrets: secretsFromEnv(env), compose: composeFor(state.config, deps) };
}

export function keycloakAdminFor(config: KoonjConfig, env: Record<string, string>, deps: Deps): KeycloakAdmin {
  const password = env.KEYCLOAK_ADMIN_PASSWORD;
  if (!password) throw new KoonjError('KEYCLOAK_ADMIN_PASSWORD is missing from .env.');
  // The published port always reaches Keycloak from this machine, whatever its public URL.
  return new KeycloakAdmin(`http://127.0.0.1:${config.ports.keycloak}`, env.KEYCLOAK_ADMIN || 'admin', password, deps.fetchImpl);
}

/** Whether any container of the stack is running. */
export async function isRunning(compose: Compose): Promise<boolean> {
  try {
    return (await compose.ps()).some((service) => service.state === 'running');
  } catch {
    return false;
  }
}
