import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureBundle,
  extractBundle,
  fetchManifest,
  manifestUrl,
  releasesBaseUrl,
  resolveAgainst,
  type FetchLike,
} from '../../../src/core/bundle/fetch.js';
import { parseManifest, type Manifest } from '../../../src/core/bundle/manifest.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'koonj-bundle-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Builds a tarball shaped like koonj-cli-<version>.tar.gz. */
async function makeTarball(roots: string[] = ['koonj-cli-1.2.3']): Promise<{ file: string; sha256: string; size: number }> {
  const src = join(dir, 'src');
  for (const root of roots) {
    await mkdir(join(src, root, 'keycloak'), { recursive: true });
    await writeFile(join(src, root, 'docker-compose.yml'), 'name: koonj\n');
    await writeFile(join(src, root, 'keycloak', 'koonj-realm.json'), '{}\n');
  }
  const file = join(dir, 'bundle.tar.gz');
  await tar.c({ gzip: true, file, cwd: src }, roots);
  const bytes = await readFile(file);
  return { file, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

function manifestFor(bundle: { sha256: string; size: number }, url: string): Manifest {
  const digest = `sha256:${'a'.repeat(64)}`;
  return parseManifest(
    {
      schemaVersion: 1,
      name: 'koonj',
      version: '1.2.3',
      releaseTag: '1.2.3',
      createdAt: '2026-11-29T00:00:00Z',
      source: { repository: 'https://github.com/atmenterprise/koonj', commit: 'abc' },
      bundle: { file: 'koonj-cli-1.2.3.tar.gz', url, rootDirectory: 'koonj-cli-1.2.3', format: 'tar.gz', ...bundle },
      requirements: { docker: { minimumVersion: '24.0.0' }, compose: { minimumVersion: '2.17.0' } },
      images: {
        'koonj-server': {
          repository: 'appsthatmatter/koonj-server',
          tag: '1.2.3',
          digest,
          reference: `appsthatmatter/koonj-server:1.2.3@${digest}`,
          platforms: ['linux/amd64', 'linux/arm64'],
        },
      },
    },
    'test',
  );
}

describe('release URLs', () => {
  it('follows the GitHub Releases layout with bare version tags', () => {
    const base = 'https://github.com/atmenterprise/koonj/releases';
    expect(manifestUrl('latest', base)).toBe(`${base}/latest/download/manifest.json`);
    expect(manifestUrl('1.2.3', base)).toBe(`${base}/download/1.2.3/manifest.json`);
  });

  it('honours KOONJ_RELEASES_URL', () => {
    expect(releasesBaseUrl({ KOONJ_RELEASES_URL: 'https://mirror.example.com/koonj/' })).toBe('https://mirror.example.com/koonj');
  });

  it('resolves relative bundle URLs against the manifest location', () => {
    expect(resolveAgainst('b.tar.gz', 'https://x.test/r/1.2.3/manifest.json')).toBe('https://x.test/r/1.2.3/b.tar.gz');
    expect(resolveAgainst('b.tar.gz', '/tmp/rel/manifest.json')).toBe(resolve('/tmp/rel', 'b.tar.gz'));
    expect(resolveAgainst('https://cdn.test/b.tar.gz', '/tmp/rel/manifest.json')).toBe('https://cdn.test/b.tar.gz');
  });
});

describe('parseManifest', () => {
  it('asks for a CLI update on a newer schema', () => {
    expect(() => parseManifest({ schemaVersion: 2 }, 'm.json')).toThrow(/newer format/);
  });

  it('rejects a malformed checksum', () => {
    expect(() => manifestFor({ sha256: 'nope', size: 1 }, 'x')).toThrow(/invalid/);
  });

  it('loads from a local file', async () => {
    const path = join(dir, 'manifest.json');
    const manifest = manifestFor({ sha256: 'b'.repeat(64), size: 10 }, 'koonj-cli-1.2.3.tar.gz');
    await writeFile(path, JSON.stringify(manifest));
    expect(await fetchManifest(path)).toEqual(manifest);
  });
});

describe('extractBundle', () => {
  it('extracts the single top-level directory to the destination', async () => {
    const { file, sha256 } = await makeTarball();
    const dest = join(dir, 'releases', '1.2.3');
    await extractBundle(file, dest, { sha256, rootDirectory: 'koonj-cli-1.2.3' });
    expect(await readFile(join(dest, 'docker-compose.yml'), 'utf8')).toBe('name: koonj\n');
    expect((await readFile(join(dest, '.koonj-bundle'), 'utf8')).trim()).toBe(sha256);
  });

  it('refuses a tarball whose checksum does not match, leaving no partial output', async () => {
    const { file } = await makeTarball();
    const dest = join(dir, 'releases', '1.2.3');
    await expect(extractBundle(file, dest, { sha256: 'c'.repeat(64) })).rejects.toThrow(/checksum/);
    await expect(stat(dest)).rejects.toThrow();
  });

  it('refuses a tarball with more than one top-level directory', async () => {
    const { file } = await makeTarball(['a', 'b']);
    await expect(extractBundle(file, join(dir, 'out'))).rejects.toThrow(/single top-level/);
  });

  it('refuses an unexpected root directory', async () => {
    const { file } = await makeTarball(['koonj-cli-9.9.9']);
    await expect(extractBundle(file, join(dir, 'out'), { rootDirectory: 'koonj-cli-1.2.3' })).rejects.toThrow(/expected koonj-cli-1.2.3/);
  });
});

describe('ensureBundle', () => {
  it('downloads, verifies and extracts once, then reuses the copy', async () => {
    const tarball = await makeTarball();
    const bytes = await readFile(tarball.file);
    const manifestLocation = 'https://github.com/atmenterprise/koonj/releases/download/1.2.3/manifest.json';
    const manifest = manifestFor(tarball, 'koonj-cli-1.2.3.tar.gz');
    const fetchImpl = vi.fn<FetchLike>(async () => new Response(bytes, { headers: { 'content-length': String(bytes.length) } }));
    const onProgress = vi.fn();
    const dest = join(dir, 'releases', '1.2.3');

    expect(await ensureBundle(manifest, manifestLocation, dest, { fetchImpl, onProgress })).toEqual({ source: 'downloaded' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://github.com/atmenterprise/koonj/releases/download/1.2.3/koonj-cli-1.2.3.tar.gz',
      expect.anything(),
    );
    expect(onProgress).toHaveBeenLastCalledWith({ receivedBytes: bytes.length, totalBytes: bytes.length });

    expect(await ensureBundle(manifest, manifestLocation, dest, { fetchImpl })).toEqual({ source: 'cached' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports HTTP failures clearly', async () => {
    const manifest = manifestFor({ sha256: 'd'.repeat(64), size: 1 }, 'https://x.test/missing.tar.gz');
    const fetchImpl: FetchLike = async () => new Response('nope', { status: 404 });
    await expect(ensureBundle(manifest, 'https://x.test/manifest.json', join(dir, 'out'), { fetchImpl })).rejects.toThrow(/HTTP 404/);
  });
});
