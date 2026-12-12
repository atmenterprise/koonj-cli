import { constants } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { servesHttps } from '../config/derive.js';
import type { KoonjConfig } from '../config/schema.js';
import { checkDocker, detectDocker, type DockerRequirements } from '../docker/detect.js';
import { dockerResources, exists, formatBytes, freeDiskBytes, GiB, probePort } from '../system/system.js';
import { readState } from '../state/state.js';
import { composeFor, isRunning, type Deps } from './context.js';
import { tlsChecks } from './tls.js';

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface Check {
  id: string;
  status: CheckStatus;
  message: string;
  hint?: string;
}

/** Used when no release manifest is at hand. Keep in step with koonj's cd.yml. */
export const DEFAULT_REQUIREMENTS: DockerRequirements = {
  docker: { minimumVersion: '24.0.0' },
  compose: { minimumVersion: '2.17.0' },
};

/** The stack's memory limits add up to about 7 GB; it idles well below that. */
const MIN_MEMORY = 4 * GiB;
const RECOMMENDED_MEMORY = 6 * GiB;
const MIN_DISK = 5 * GiB;

/** Directories Docker Desktop for Mac shares with containers by default. */
const MAC_SHARED_ROOTS = ['/Users', '/Volumes', '/private', '/tmp', '/var/folders'];

export interface DoctorOptions {
  /** The config about to be installed, or the installed one. Port, data and FUSE checks need it. */
  config?: KoonjConfig;
  requirements?: DockerRequirements;
  /** The stack is already running, so its own ports are expected to be taken. */
  stackRunning?: boolean;
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function portChecks(config: KoonjConfig): Promise<Check[]> {
  const ports: [string, number][] = [
    ['console', config.ports.ui],
    ['Keycloak', config.ports.keycloak],
    ['PostgreSQL', config.ports.postgres],
  ];
  if (servesHttps(config)) ports.push(['console HTTPS', config.ports.uiHttps], ['Keycloak HTTPS', config.ports.keycloakHttps]);
  if (config.observability.enabled) ports.push(['OpenObserve', config.ports.openobserve]);
  const states = await Promise.all(ports.map(([, port]) => probePort(port)));
  return ports.map(([name, port], index): Check => {
    const state = states[index];
    if (state === 'in-use') {
      return {
        id: `port-${port}`,
        status: 'fail',
        message: `Port ${port} (${name}) is already in use.`,
        hint: 'Stop whatever is using it, or choose another port.',
      };
    }
    return { id: `port-${port}`, status: 'pass', message: `Port ${port} (${name}) is free` };
  });
}

async function dataDirCheck(config: KoonjConfig, platform: NodeJS.Platform): Promise<Check[]> {
  const checks: Check[] = [];
  const dir = config.dataDir;
  const info = await stat(dir).catch(() => null);
  if (info && !info.isDirectory()) {
    checks.push({ id: 'data-dir', status: 'fail', message: `${dir} exists but is not a directory.` });
  } else if (info && !(await exists(dir, constants.W_OK))) {
    checks.push({ id: 'data-dir', status: 'fail', message: `${dir} is not writable.` });
  } else {
    checks.push({ id: 'data-dir', status: 'pass', message: `Data directory ${dir}${info ? '' : ' (will be created)'}` });
  }
  if (platform === 'darwin' && !MAC_SHARED_ROOTS.some((root) => within(dir, root))) {
    checks.push({
      id: 'data-dir-sharing',
      status: 'warn',
      message: `${dir} is outside the folders Docker Desktop shares by default.`,
      hint: 'Add it under Docker Desktop → Settings → Resources → File sharing.',
    });
  }
  return checks;
}

async function fuseChecks(config: KoonjConfig, platform: NodeJS.Platform, deploymentDir: string): Promise<Check[]> {
  if (platform !== 'linux') {
    return [
      {
        id: 'fuse-platform',
        status: 'fail',
        message: 'The FUSE and SMB gateways need a Linux Docker host.',
        hint: 'Turn them off (koonj config set fuse.enabled false) and use `koonj mount` to mount the catalog on this computer instead.',
      },
    ];
  }
  const checks: Check[] = [];
  checks.push(
    (await exists('/dev/fuse'))
      ? { id: 'fuse-device', status: 'pass', message: '/dev/fuse is available' }
      : { id: 'fuse-device', status: 'fail', message: '/dev/fuse is missing.', hint: 'Load the fuse kernel module: sudo modprobe fuse' },
  );
  if (!(await exists(config.fuse.mountPoint))) {
    checks.push({
      id: 'fuse-mount',
      status: 'fail',
      message: `The FUSE mount point ${config.fuse.mountPoint} does not exist.`,
      hint: `Prepare it: sudo KOONJ_FUSE_BACKING_DIR=${config.dataDir} KOONJ_FUSE_MOUNT_POINT=${config.fuse.mountPoint} ${join(deploymentDir, 'setup-host-mount.sh')}`,
    });
  }
  return checks;
}

/** Checks that this machine can run Koonj. Never throws: problems become failed checks. */
export async function runDoctor(deps: Deps, options: DoctorOptions = {}): Promise<Check[]> {
  const requirements = options.requirements ?? DEFAULT_REQUIREMENTS;
  const info = await detectDocker(deps.runners.run);
  const checks: Check[] = checkDocker(info, requirements).map((check) => ({
    id: check.id,
    status: check.ok ? 'pass' : 'fail',
    message: check.message,
    ...(check.hint !== undefined && { hint: check.hint }),
  }));

  if (info.serverVersion) {
    const resources = await dockerResources(deps.runners.run);
    if (resources.memoryBytes !== null) {
      const memory = formatBytes(resources.memoryBytes);
      const hint = 'Give Docker more memory (Docker Desktop → Settings → Resources).';
      checks.push(
        resources.memoryBytes < MIN_MEMORY
          ? { id: 'memory', status: 'fail', message: `Docker has ${memory} of memory; Koonj needs at least 4 GB.`, hint }
          : resources.memoryBytes < RECOMMENDED_MEMORY
            ? { id: 'memory', status: 'warn', message: `Docker has ${memory} of memory; 6 GB or more is recommended.`, hint }
            : { id: 'memory', status: 'pass', message: `Docker has ${memory} of memory` },
      );
    }
    if (resources.osType && resources.osType !== 'linux') {
      checks.push({
        id: 'container-os',
        status: 'fail',
        message: `Docker is running ${resources.osType} containers; Koonj needs Linux containers.`,
        hint: 'Right-click the Docker Desktop tray icon and choose "Switch to Linux containers…".',
      });
    }
    if (resources.architecture && !/^(x86_64|amd64|aarch64|arm64)$/.test(resources.architecture)) {
      checks.push({
        id: 'architecture',
        status: 'fail',
        message: `Koonj images are published for amd64 and arm64, not ${resources.architecture}.`,
      });
    }
  }

  const disk = await freeDiskBytes(deps.paths.home);
  if (disk !== null) {
    checks.push(
      disk < MIN_DISK
        ? {
            id: 'disk',
            status: 'warn',
            message: `Only ${formatBytes(disk)} free for ${deps.paths.home}; images and data need 5 GB or more.`,
          }
        : { id: 'disk', status: 'pass', message: `${formatBytes(disk)} free disk space` },
    );
  }

  if (options.config) {
    if (!options.stackRunning) checks.push(...(await portChecks(options.config)));
    checks.push(...(await dataDirCheck(options.config, deps.platform)));
    checks.push(...(await tlsChecks(options.config, deps)));
    if (options.config.fuse.enabled) checks.push(...(await fuseChecks(options.config, deps.platform, deps.paths.deploymentDir)));
  }
  return checks;
}

export function failures(checks: readonly Check[]): Check[] {
  return checks.filter((check) => check.status === 'fail');
}

/** Doctor for the current machine: with the installed config (ports, data folder, FUSE) when there is one. */
export async function doctorChecks(deps: Deps): Promise<Check[]> {
  const state = await readState(deps.paths.stateFile).catch(() => null);
  if (!state) return runDoctor(deps);
  const running = await isRunning(composeFor(state.config, deps));
  return runDoctor(deps, { config: state.config, stackRunning: running });
}
