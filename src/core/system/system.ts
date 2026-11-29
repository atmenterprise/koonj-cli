import { access, constants, statfs } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
import { defaultRunner, defaultInteractiveRunner, type InteractiveRunner, type Runner } from '../exec.js';

export type PortState = 'free' | 'in-use' | 'unknown';

function tryListen(port: number, host: string): Promise<PortState> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', (error: NodeJS.ErrnoException) => {
      // EACCES: ports below 1024 need root here, but Docker binds them itself.
      resolve(error.code === 'EADDRINUSE' ? 'in-use' : 'unknown');
    });
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve('free')));
  });
}

/**
 * Whether something on this machine already listens on `port`. Probes both
 * the wildcard and loopback addresses, because on macOS a loopback listener
 * does not stop a wildcard bind (and vice versa) but would still shadow it.
 */
export async function probePort(port: number): Promise<PortState> {
  // One after the other: on Linux, binding 127.0.0.1:port while 0.0.0.0:port is
  // held (even by this probe) fails with EADDRINUSE, so probing both at once
  // would report every free port as taken.
  const results = [await tryListen(port, '0.0.0.0'), await tryListen(port, '127.0.0.1')];
  if (results.includes('in-use')) return 'in-use';
  return results.every((state) => state === 'free') ? 'free' : 'unknown';
}

/** The first free port at or after `preferred`, for suggesting an alternative. */
export async function suggestPort(preferred: number, alternatives: readonly number[] = []): Promise<number> {
  for (const port of [preferred, ...alternatives]) {
    if ((await probePort(port)) !== 'in-use') return port;
  }
  return preferred;
}

/** Free bytes on the filesystem holding `path` (or its nearest existing parent). */
export async function freeDiskBytes(path: string): Promise<number | null> {
  let current = path;
  for (;;) {
    try {
      const stats = await statfs(current);
      return stats.bavail * stats.bsize;
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

export interface DockerResources {
  memoryBytes: number | null;
  architecture: string | null;
  operatingSystem: string | null;
  /** linux, or windows when Docker Desktop is in Windows-containers mode. */
  osType: string | null;
}

export async function dockerResources(run: Runner = defaultRunner): Promise<DockerResources> {
  const result = await run('docker', ['info', '--format', '{{json .}}'], { timeoutMs: 15_000 });
  try {
    const info = JSON.parse(result.stdout) as { MemTotal?: number; Architecture?: string; OperatingSystem?: string; OSType?: string };
    return {
      memoryBytes: typeof info.MemTotal === 'number' ? info.MemTotal : null,
      architecture: info.Architecture ?? null,
      operatingSystem: info.OperatingSystem ?? null,
      osType: info.OSType ?? null,
    };
  } catch {
    return { memoryBytes: null, architecture: null, operatingSystem: null, osType: null };
  }
}

export async function exists(path: string, mode = constants.F_OK): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Opens a URL in the default browser. Resolves false when no opener is available. */
export async function openUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
  interactive: InteractiveRunner = defaultInteractiveRunner,
): Promise<boolean> {
  // On Windows, `cmd /c start` mangles URLs containing & or quotes; Start-Process does not.
  // URLs reaching here are validated http(s) origins, so they contain no single quotes.
  const [file, args] =
    platform === 'darwin'
      ? ['open', [url]]
      : platform === 'win32'
        ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${url.replace(/'/g, "''")}'`]]
        : ['xdg-open', [url]];
  return (await interactive(file, args)) === 0;
}

export const GiB = 1024 ** 3;

export function formatBytes(bytes: number): string {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}
