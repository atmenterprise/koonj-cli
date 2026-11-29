import { rm } from 'node:fs/promises';
import { keycloakUrl, openobserveUrl, uiUrl } from '../config/derive.js';
import type { ServiceStatus } from '../docker/compose.js';
import { task, type Emit } from '../tasks.js';
import { loadInstallation, type Deps, type Installation } from './context.js';
import { previousDeploymentDir } from './deployment.js';
import { credentialsPath, startStack } from './install.js';

export async function start(deps: Deps, emit: Emit): Promise<Installation> {
  const install = await loadInstallation(deps);
  await task(emit, 'start', 'Start Koonj', (progress) => startStack(install.compose, progress));
  return install;
}

export async function stop(deps: Deps, emit: Emit): Promise<void> {
  const install = await loadInstallation(deps);
  await task(emit, 'stop', 'Stop Koonj', () => install.compose.stop());
}

export async function restart(deps: Deps, emit: Emit): Promise<Installation> {
  const install = await loadInstallation(deps);
  await task(emit, 'stop', 'Stop Koonj', () => install.compose.stop());
  await task(emit, 'start', 'Start Koonj', (progress) => startStack(install.compose, progress));
  return install;
}

export type Overall = 'running' | 'degraded' | 'starting' | 'stopped';

export interface StackStatus {
  version: string;
  overall: Overall;
  services: { service: string; state: string; health: string; status: string }[];
  urls: { console: string; keycloak: string; openobserve?: string };
}

export function summarise(expected: readonly string[], containers: readonly ServiceStatus[]): StackStatus['services'] {
  return expected.map((service) => {
    const container = containers.find((entry) => entry.service === service);
    return container
      ? { service, state: container.state, health: container.health, status: container.status }
      : { service, state: 'not created', health: '', status: '' };
  });
}

export function overall(services: StackStatus['services']): Overall {
  const running = services.filter((service) => service.state === 'running');
  if (running.length === 0) return 'stopped';
  if (services.some((service) => service.health === 'unhealthy' || (service.state !== 'running' && service.state !== 'not created'))) {
    return 'degraded';
  }
  if (running.length < services.length) return 'degraded';
  if (services.some((service) => service.health === 'starting')) return 'starting';
  return 'running';
}

export async function status(deps: Deps): Promise<StackStatus> {
  const install = await loadInstallation(deps);
  const [expected, containers] = await Promise.all([install.compose.services(), install.compose.ps()]);
  const services = summarise(expected, containers);
  return {
    version: install.state.version,
    overall: overall(services),
    services,
    urls: {
      console: uiUrl(install.config),
      keycloak: keycloakUrl(install.config),
      ...(install.config.observability.enabled && { openobserve: openobserveUrl(install.config) }),
    },
  };
}

export interface UninstallOptions {
  /** Also delete the database/broker volumes, the deployment and downloaded releases. */
  purge?: boolean;
}

export interface UninstallResult {
  removed: string[];
  kept: string[];
}

/**
 * Removes the containers. Without `purge`, the volumes and .env stay, so a
 * later `koonj install` picks up the same data and secrets. The data
 * directory and backups are never deleted: they hold the user's files.
 */
export async function uninstall(deps: Deps, emit: Emit, options: UninstallOptions = {}): Promise<UninstallResult> {
  const install = await loadInstallation(deps);
  const { paths } = deps;
  await task(emit, 'down', options.purge ? 'Remove the containers and their data' : 'Remove the containers', () =>
    install.compose.down({ removeVolumes: options.purge ?? false }),
  );
  const removed = ['containers'];
  const kept = [`data directory ${install.config.dataDir}`, `backups in ${paths.backupsDir}`];
  await rm(paths.stateFile, { force: true });
  if (options.purge) {
    await task(emit, 'files', 'Remove the deployment files', async () => {
      await rm(paths.deploymentDir, { recursive: true, force: true });
      await rm(previousDeploymentDir(paths), { recursive: true, force: true });
      await rm(paths.releasesDir, { recursive: true, force: true });
      // Its accounts lived in the deleted Keycloak database.
      await rm(credentialsPath(deps), { force: true });
    });
    removed.push('database and broker volumes', 'configuration and secrets', 'downloaded releases');
  } else {
    kept.unshift('database and broker volumes', `configuration and secrets in ${paths.envFile}`);
  }
  return { removed, kept };
}
