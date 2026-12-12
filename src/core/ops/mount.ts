import { mkdir, readdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { uiUrl } from '../config/derive.js';
import { KoonjError } from '../errors.js';
import { registerSecret } from '../redact.js';
import { exists } from '../system/system.js';
import { task, type Emit } from '../tasks.js';
import { isRunning, keycloakAdminFor, loadInstallation, projectName, type Deps } from './context.js';

/** Java the koonj-fuse JAR is built for (the image uses eclipse-temurin:21). */
const JAVA_MAJOR = 21;

export interface MountPlan {
  /** Script the bundle ships for this platform. */
  script: string;
  /** Command and arguments that run it. */
  command: [string, string[]];
  /** Environment the script and the FUSE agent read. */
  env: Record<string, string>;
  mountPoint: string;
}

export function defaultMountPoint(platform: NodeJS.Platform, home: string = homedir()): string {
  if (platform === 'win32') return 'K:\\';
  return join(home, 'Koonj');
}

/** The bundle's host script for a platform: PowerShell on Windows, POSIX sh elsewhere. */
export function mountCommand(platform: NodeJS.Platform, deploymentDir: string): { script: string; command: [string, string[]] } {
  if (platform === 'win32') {
    const script = join(deploymentDir, 'scripts', 'fuse', 'run-koonj-fuse.ps1');
    // -ExecutionPolicy Bypass applies to this process only; the script is part of the verified bundle.
    return { script, command: ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]] };
  }
  const script = join(deploymentDir, 'scripts', 'fuse', 'run-koonj-fuse.sh');
  return { script, command: ['sh', [script]] };
}

/** Parses the major version from `java -version` output ("21.0.5", or "1.8.0_402" → 8). */
export function javaMajor(output: string): number | null {
  const match = output.match(/version "(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const major = Number(match[1]);
  return major === 1 ? Number(match[2]) : major;
}

/** WinFsp's DLL for this CPU, or null when WinFsp is not installed. */
export async function findWinFsp(env: NodeJS.ProcessEnv, arch: string = process.arch): Promise<string | null> {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, 'C:\\Program Files (x86)'].filter((root): root is string => Boolean(root));
  const dll = arch === 'arm64' ? 'winfsp-a64.dll' : arch === 'ia32' ? 'winfsp-x86.dll' : 'winfsp-x64.dll';
  for (const root of roots) {
    const candidate = join(root, 'WinFsp', 'bin', dll);
    if (await exists(candidate)) return candidate;
  }
  return null;
}

async function checkJava(deps: Deps): Promise<void> {
  const result = await deps.runners.run('java', ['-version'], { timeoutMs: 15_000 });
  const hint = `Install Java ${JAVA_MAJOR} or newer, e.g. Eclipse Temurin: https://adoptium.net`;
  if (result.notFound) throw new KoonjError('Java is not installed or not on PATH.', hint);
  const major = javaMajor(`${result.stderr}\n${result.stdout}`);
  if (major !== null && major < JAVA_MAJOR) throw new KoonjError(`Java ${major} is too old; the Koonj FUSE agent needs Java ${JAVA_MAJOR}.`, hint);
}

async function checkFuseDriver(deps: Deps): Promise<Record<string, string>> {
  if (deps.platform === 'win32') {
    const dll = await findWinFsp(deps.env);
    if (!dll) throw new KoonjError('WinFsp is not installed.', 'Install it from https://winfsp.dev/rel/, then run `koonj mount` again.');
    return { KOONJ_WINFSP_DLL: dll };
  }
  if (deps.platform === 'darwin') {
    if (!(await exists('/Library/Filesystems/macfuse.fs'))) {
      throw new KoonjError('macFUSE is not installed.', 'Install it from https://osxfuse.github.io (allow its system extension when asked), then try again.');
    }
    return {};
  }
  if (!(await exists('/dev/fuse'))) throw new KoonjError('/dev/fuse is missing.', 'Install fuse3 and load the module: sudo modprobe fuse');
  return {};
}

/**
 * Copies koonj-fuse.jar out of the published image into deployment/lib,
 * where the bundle's scripts look for it. Uses `docker create` + `docker cp`,
 * so nothing runs and the JAR always matches the installed version.
 */
async function ensureJar(deps: Deps, version: string): Promise<string> {
  const lib = join(deps.paths.deploymentDir, 'lib');
  const jar = join(lib, 'koonj-fuse.jar');
  if (await exists(jar)) return jar;
  await mkdir(lib, { recursive: true });
  const image = `appsthatmatter/koonj-fuse:${version}`;
  const name = `${projectName(deps.env)}-fuse-jar-${process.pid}`;
  const created = await deps.runners.run('docker', ['create', '--name', name, image], { timeoutMs: 600_000 });
  if (created.exitCode !== 0) {
    throw new KoonjError(`Could not get ${image}.`, created.stderr.trim().split('\n').at(-1) ?? undefined);
  }
  try {
    const temp = join(lib, `.koonj-fuse-${process.pid}.jar`);
    const copied = await deps.runners.run('docker', ['cp', `${name}:/app/koonj-fuse.jar`, temp]);
    if (copied.exitCode !== 0) throw new KoonjError(`Could not copy the FUSE agent out of ${image}.`);
    await rename(temp, jar);
  } finally {
    await deps.runners.run('docker', ['rm', '--force', name]);
  }
  return jar;
}

async function checkMountPoint(platform: NodeJS.Platform, mountPoint: string): Promise<void> {
  if (platform === 'win32') {
    // A drive letter must be free; a folder must not exist yet (WinFsp creates it).
    if (await exists(mountPoint)) throw new KoonjError(`${mountPoint} is already in use.`, 'Choose a free drive letter: koonj mount --mount-point L:\\');
    return;
  }
  await mkdir(mountPoint, { recursive: true });
  if ((await readdir(mountPoint)).length > 0) {
    throw new KoonjError(`${mountPoint} is not empty.`, 'FUSE mounts over the folder, hiding what is in it. Choose an empty folder with --mount-point.');
  }
}

/**
 * Prepares everything the host FUSE agent needs and returns how to run it.
 * The caller runs the command attached to the terminal; Ctrl-C unmounts.
 */
export async function prepareMount(deps: Deps, emit: Emit, options: { mountPoint?: string } = {}): Promise<MountPlan> {
  const install = await loadInstallation(deps);
  if (!(await isRunning(install.compose))) throw new KoonjError('Koonj is not running.', 'Start it with `koonj start`.');
  const mountPoint = options.mountPoint ?? defaultMountPoint(deps.platform);

  const driverEnv = await task(emit, 'requirements', 'Check Java and the FUSE driver', async () => {
    await checkJava(deps);
    return checkFuseDriver(deps);
  });
  const jar = await task(emit, 'jar', 'Get the Koonj FUSE agent', () => ensureJar(deps, install.state.version));
  const secret = await task(emit, 'secret', 'Get the agent credentials', async () => {
    const value = await keycloakAdminFor(install.config, install.env, deps).agentClientSecret();
    registerSecret(value);
    return value;
  });
  await task(emit, 'mount-point', `Check ${mountPoint}`, () => checkMountPoint(deps.platform, mountPoint));

  const { script, command } = mountCommand(deps.platform, deps.paths.deploymentDir);
  if (!(await exists(script))) throw new KoonjError(`The bundle has no ${script}.`, 'Repair the deployment with `koonj upgrade --force`.');

  return {
    script,
    command,
    mountPoint,
    env: {
      ...driverEnv,
      KOONJ_FUSE_JAR: jar,
      KOONJ_FUSE_BACKING_DIR: install.config.dataDir,
      KOONJ_FUSE_MOUNT_POINT: mountPoint,
      KOONJ_FUSE_RECALL_ON_READ: 'true',
      // koonj-server has no published port; the console's proxy forwards /api/ to it.
      // With HTTP redirected to HTTPS, use the public URL, which the certificate matches.
      KOONJ_SERVER_URL: install.config.tls.mode === 'redirect' ? uiUrl(install.config) : `http://127.0.0.1:${install.config.ports.ui}`,
      // Keycloak's HTTP port always answers on this machine, and tokens carry the public issuer either way.
      KOONJ_AGENT_TOKEN_URI: `http://127.0.0.1:${install.config.ports.keycloak}/realms/koonj/protocol/openid-connect/token`,
      KOONJ_AGENT_CLIENT_ID: install.env.KOONJ_AGENT_CLIENT_ID || 'koonj-agent',
      KOONJ_AGENT_CLIENT_SECRET: secret,
      ...(install.env.KOONJ_AGENT_PROJECT_ID ? { KOONJ_AGENT_PROJECT_ID: install.env.KOONJ_AGENT_PROJECT_ID } : {}),
    },
  };
}
