import { diagnose } from '../diagnose.js';
import semver from 'semver';
import { defaultRunner, type Runner } from '../exec.js';

export interface DockerInfo {
  /** Docker CLI version, or null when the `docker` command is missing. */
  clientVersion: string | null;
  /** Docker Engine version, or null when the daemon could not be reached. */
  serverVersion: string | null;
  /** Docker Compose v2 plugin version, or null when `docker compose` is unavailable. */
  composeVersion: string | null;
  /** Why the daemon could not be reached, when it could not. */
  daemonError: string | null;
}

export interface DockerRequirements {
  docker: { minimumVersion: string };
  compose: { minimumVersion: string };
}

export type CheckId = 'docker-cli' | 'docker-daemon' | 'docker-version' | 'compose' | 'compose-version';

export interface CheckResult {
  id: CheckId;
  ok: boolean;
  message: string;
  hint?: string;
}

interface VersionJson {
  Client?: { Version?: string };
  Server?: { Version?: string } | null;
}

function parseVersionJson(stdout: string): VersionJson {
  try {
    return JSON.parse(stdout) as VersionJson;
  } catch {
    return {};
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() ?? '';
}

export async function detectDocker(run: Runner = defaultRunner): Promise<DockerInfo> {
  const version = await run('docker', ['version', '--format', '{{json .}}'], { timeoutMs: 15_000 });
  if (version.notFound) {
    return { clientVersion: null, serverVersion: null, composeVersion: null, daemonError: null };
  }

  // `docker version` prints the client section even when the daemon is down,
  // then exits non-zero with the connection error on stderr.
  const parsed = parseVersionJson(version.stdout);
  const clientVersion = parsed.Client?.Version ?? null;
  const serverVersion = parsed.Server?.Version ?? null;
  const daemonError = serverVersion ? null : firstLine(version.stderr) || 'The Docker daemon did not respond.';

  const compose = await run('docker', ['compose', 'version', '--short'], { timeoutMs: 15_000 });
  const composeVersion = compose.exitCode === 0 ? firstLine(compose.stdout) || null : null;

  return { clientVersion, serverVersion, composeVersion, daemonError };
}

function meets(actual: string, minimum: string): boolean {
  const coerced = semver.coerce(actual);
  return coerced !== null && semver.gte(coerced, minimum);
}

/**
 * Turns detected versions into pass/fail checks. Later checks are skipped
 * when an earlier one makes them meaningless (no CLI → no daemon check).
 */
export function checkDocker(info: DockerInfo, requirements: DockerRequirements): CheckResult[] {
  const results: CheckResult[] = [];

  if (!info.clientVersion) {
    results.push({
      id: 'docker-cli',
      ok: false,
      message: 'Docker is not installed or not on PATH.',
      hint: 'Install Docker Desktop (macOS/Windows) or Docker Engine (Linux): https://docs.docker.com/get-docker/',
    });
    return results;
  }
  results.push({ id: 'docker-cli', ok: true, message: `Docker CLI ${info.clientVersion}` });

  if (!info.serverVersion) {
    // Docker's own wording ("failed to connect to the docker API at unix:///…") only helps when it is unusual.
    const known = info.daemonError ? diagnose(info.daemonError) : null;
    const notRunning = known === null ? info.daemonError === null : known.message === 'Docker is not running.';
    results.push({
      id: 'docker-daemon',
      ok: false,
      message: notRunning ? 'Docker is installed but not running.' : (known?.message ?? `Docker is installed but not reachable: ${info.daemonError}`),
      hint: notRunning || !known ? 'Start Docker Desktop, or run `sudo systemctl start docker` on Linux.' : known.hint,
    });
  } else {
    results.push({ id: 'docker-daemon', ok: true, message: `Docker Engine ${info.serverVersion} is running` });
    const minimum = requirements.docker.minimumVersion;
    results.push(
      meets(info.serverVersion, minimum)
        ? { id: 'docker-version', ok: true, message: `Docker Engine meets the minimum ${minimum}` }
        : {
            id: 'docker-version',
            ok: false,
            message: `Docker Engine ${info.serverVersion} is older than the required ${minimum}.`,
            hint: 'Update Docker to a newer release.',
          },
    );
  }

  if (!info.composeVersion) {
    results.push({
      id: 'compose',
      ok: false,
      message: 'Docker Compose v2 (`docker compose`) is not available.',
      hint: 'Docker Desktop includes it. On Linux, install the docker-compose-plugin package.',
    });
    return results;
  }
  results.push({ id: 'compose', ok: true, message: `Docker Compose ${info.composeVersion}` });

  const minimum = requirements.compose.minimumVersion;
  results.push(
    meets(info.composeVersion, minimum)
      ? { id: 'compose-version', ok: true, message: `Docker Compose meets the minimum ${minimum}` }
      : {
          id: 'compose-version',
          ok: false,
          message: `Docker Compose ${info.composeVersion} is older than the required ${minimum}.`,
          hint: 'Update Docker Desktop or the docker-compose-plugin package.',
        },
  );
  return results;
}
