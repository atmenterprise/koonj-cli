import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { KoonjError } from '../errors.js';
import { isNodeError } from '../fs.js';
import { parseManifest, type Manifest } from './manifest.js';

/** GitHub Releases of the koonj repository. Override with KOONJ_RELEASES_URL (e.g. a mirror). */
export const DEFAULT_RELEASES_URL = 'https://github.com/atmenterprise/koonj/releases';

/** Marker written inside an extracted bundle, holding the tarball's SHA-256. */
const MARKER = '.koonj-bundle';

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export function releasesBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.KOONJ_RELEASES_URL?.trim() || DEFAULT_RELEASES_URL).replace(/\/+$/, '');
}

/** Where a release's manifest lives. Release tags are bare versions (`1.2.3`), not `v1.2.3`. */
export function manifestUrl(version: string, base: string = releasesBaseUrl()): string {
  return version === 'latest'
    ? `${base}/latest/download/manifest.json`
    : `${base}/download/${encodeURIComponent(version)}/manifest.json`;
}

function isRemote(location: string): boolean {
  return /^https?:\/\//i.test(location);
}

function toLocalPath(location: string): string {
  return location.startsWith('file:') ? fileURLToPath(location) : resolve(location);
}

/** Resolves a bundle URL from the manifest against where the manifest came from. */
export function resolveAgainst(location: string, base: string): string {
  if (isRemote(location) || location.startsWith('file:')) return location;
  if (isRemote(base)) return new URL(location, base).toString();
  return resolve(dirname(toLocalPath(base)), location);
}

async function httpGet(url: string, fetchImpl: FetchLike, what: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': 'koonj-cli' } });
  } catch (error) {
    throw new KoonjError(`Could not download the ${what} from ${url}.`, 'Check your internet connection or proxy settings.', {
      cause: error,
    });
  }
  if (!response.ok) {
    const hint = response.status === 404 ? 'Check that this Koonj version exists.' : undefined;
    throw new KoonjError(`Downloading the ${what} from ${url} failed: HTTP ${response.status}.`, hint);
  }
  return response;
}

/** Loads a release manifest from an http(s) URL, a file:// URL or a local path. */
export async function fetchManifest(location: string, fetchImpl: FetchLike = fetch): Promise<Manifest> {
  let text: string;
  if (isRemote(location)) {
    text = await (await httpGet(location, fetchImpl, 'release manifest')).text();
  } else {
    try {
      text = await readFile(toLocalPath(location), 'utf8');
    } catch (error) {
      throw new KoonjError(`Could not read the release manifest at ${location}.`, undefined, { cause: error });
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new KoonjError(`The release manifest at ${location} is not valid JSON.`, undefined, { cause: error });
  }
  return parseManifest(json, location);
}

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

export interface BundleOptions {
  fetchImpl?: FetchLike;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface BundleExpectations {
  sha256?: string;
  size?: number;
  /** The single top-level directory the tarball must contain. */
  rootDirectory?: string;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function downloadTo(url: string, file: string, options: BundleOptions): Promise<void> {
  const response = await httpGet(url, options.fetchImpl ?? fetch, 'Koonj bundle');
  if (!response.body) throw new KoonjError(`The server returned an empty response for ${url}.`);
  const header = response.headers.get('content-length');
  const totalBytes = header ? Number(header) : null;
  let receivedBytes = 0;
  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      options.onProgress?.({ receivedBytes, totalBytes });
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), progress, createWriteStream(file));
}

async function readMarker(directory: string): Promise<string | null> {
  try {
    return (await readFile(join(directory, MARKER), 'utf8')).trim();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

/**
 * Verifies and extracts a bundle tarball into `destination`. The tarball's
 * single top-level directory becomes `destination` itself. Extraction goes
 * to a temporary sibling first, so a failed or interrupted run never leaves
 * a partial bundle in place.
 */
export async function extractBundle(tarball: string, destination: string, expect: BundleExpectations = {}): Promise<void> {
  const info = await stat(tarball).catch((error: unknown) => {
    throw new KoonjError(`Bundle not found: ${tarball}`, undefined, { cause: error });
  });
  if (expect.size !== undefined && info.size !== expect.size) {
    throw new KoonjError(`The bundle is ${info.size} bytes but the manifest says ${expect.size}. The download may be incomplete.`);
  }
  const sha256 = await sha256File(tarball);
  if (expect.sha256 !== undefined && sha256 !== expect.sha256) {
    throw new KoonjError(
      'The bundle checksum does not match the release manifest.',
      'Delete the download and try again. If it keeps failing, the release may have been tampered with.',
    );
  }

  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const staging = join(parent, `.extract-${randomBytes(6).toString('hex')}`);
  await mkdir(staging);
  try {
    // tar refuses absolute paths and `..` entries unless preservePaths is set.
    await tar.x({ file: tarball, cwd: staging, strict: true });
    const entries = (await readdir(staging, { withFileTypes: true })).filter((entry) => entry.name !== '.DS_Store');
    const [root] = entries;
    if (entries.length !== 1 || !root?.isDirectory()) {
      throw new KoonjError('The bundle must contain a single top-level directory.');
    }
    if (expect.rootDirectory !== undefined && root.name !== expect.rootDirectory) {
      throw new KoonjError(`The bundle's top-level directory is ${root.name}, expected ${expect.rootDirectory}.`);
    }
    const extracted = join(staging, root.name);
    await writeFile(join(extracted, MARKER), `${sha256}\n`);
    await rm(destination, { recursive: true, force: true });
    await rename(extracted, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Where an ensured bundle came from: already extracted, a local file, or the network. */
export type BundleSource = 'cached' | 'local' | 'downloaded';

/**
 * Makes the release described by `manifest` available at `destination`,
 * downloading and verifying it unless an identical copy is already there.
 * `manifestLocation` is used to resolve a relative bundle URL.
 */
export async function ensureBundle(
  manifest: Manifest,
  manifestLocation: string,
  destination: string,
  options: BundleOptions = {},
): Promise<{ source: BundleSource }> {
  if ((await readMarker(destination)) === manifest.bundle.sha256) return { source: 'cached' };

  const expect: BundleExpectations = {
    sha256: manifest.bundle.sha256,
    size: manifest.bundle.size,
    rootDirectory: manifest.bundle.rootDirectory,
  };
  const location = resolveAgainst(manifest.bundle.url, manifestLocation);
  if (!isRemote(location)) {
    await extractBundle(toLocalPath(location), destination, expect);
    return { source: 'local' };
  }

  await mkdir(dirname(destination), { recursive: true });
  const temp = join(dirname(destination), `.download-${randomBytes(6).toString('hex')}.tar.gz`);
  try {
    await downloadTo(location, temp, options);
    await extractBundle(temp, destination, expect);
  } finally {
    await rm(temp, { force: true });
  }
  return { source: 'downloaded' };
}
