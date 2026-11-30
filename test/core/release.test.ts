import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_PACKAGE, CLI_VERSION, SUPPORTED_BUNDLES } from '../../src/build-info.js';
import { ensureBundle, fetchManifest, locateRelease, manifestUrl, releaseCandidates, type FetchLike } from '../../src/core/bundle/fetch.js';
import { MEDIA_TYPES, ociReleaseRef, parseOciRef } from '../../src/core/bundle/oci.js';
import { assertSupportedBundle, supportsBundle } from '../../src/core/compat.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'koonj-release-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function bundle(version: string) {
  const root = `koonj-cli-${version}`;
  await mkdir(join(dir, 'src', root), { recursive: true });
  await writeFile(join(dir, 'src', root, 'docker-compose.yml'), 'name: koonj\n');
  const file = join(dir, 'bundle.tar.gz');
  await tar.c({ gzip: true, file, cwd: join(dir, 'src') }, [root]);
  const tarball = await readFile(file);
  const manifest = JSON.stringify({
    schemaVersion: 1,
    name: 'koonj',
    version,
    releaseTag: version,
    createdAt: '2026-11-29T00:00:00Z',
    source: { repository: 'https://github.com/atmenterprise/koonj', commit: 'abc' },
    bundle: { file: `${root}.tar.gz`, url: `https://github.com/x/releases/download/${version}/${root}.tar.gz`, rootDirectory: root, format: 'tar.gz', sha256: sha(tarball), size: tarball.length },
    requirements: { docker: { minimumVersion: '24.0.0' }, compose: { minimumVersion: '2.17.0' } },
    images: {},
  });
  return { tarball, manifest };
}

/** A registry that, like Docker Hub, demands an anonymous bearer token first. */
function fakeRegistry(blobs: Record<string, Buffer | string>, layers: { mediaType: string; digest: string }[], log: string[] = []): FetchLike {
  return async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('authorization');
    log.push(`${url.host}${url.pathname}`);
    if (url.host === 'auth.docker.io') {
      expect(url.searchParams.get('scope')).toBe('repository:appsthatmatter/koonj-cli:pull');
      return Response.json({ token: 'anon' });
    }
    if (auth !== 'Bearer anon') {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:appsthatmatter/koonj-cli:pull"' },
      });
    }
    const match = url.pathname.match(/^\/v2\/appsthatmatter\/koonj-cli\/(manifests|blobs)\/(.+)$/);
    if (match?.[1] === 'manifests') {
      if (match[2] !== '0.1.0' && match[2] !== 'latest') return new Response('', { status: 404 });
      return Response.json({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', artifactType: MEDIA_TYPES.artifact, layers });
    }
    const blob = match?.[2] ? blobs[match[2]] : undefined;
    return blob === undefined ? new Response('', { status: 404 }) : new Response(blob);
  };
}

describe('OCI references', () => {
  it('maps Docker Hub to its API host and defaults the tag', () => {
    expect(parseOciRef('oci://docker.io/appsthatmatter/koonj-cli')).toEqual({ host: 'registry-1.docker.io', repository: 'appsthatmatter/koonj-cli', reference: 'latest' });
    expect(parseOciRef('oci://ghcr.io/atmenterprise/koonj-cli:1.2.3').reference).toBe('1.2.3');
    expect(parseOciRef(`oci://docker.io/appsthatmatter/koonj-cli@sha256:${'a'.repeat(64)}`).reference).toBe(`sha256:${'a'.repeat(64)}`);
    expect(() => parseOciRef('oci://docker.io/UPPER/x')).toThrow(/Invalid repository/);
  });

  it('uses release versions as tags', () => {
    expect(ociReleaseRef('oci://docker.io/appsthatmatter/koonj-cli', '1.2.3')).toBe('oci://docker.io/appsthatmatter/koonj-cli:1.2.3');
    expect(manifestUrl('latest', 'oci://docker.io/appsthatmatter/koonj-cli')).toBe('oci://docker.io/appsthatmatter/koonj-cli:latest');
  });
});

describe('release sources', () => {
  it('downloads from Docker Hub unless told otherwise', () => {
    expect(releaseCandidates({ release: '0.1.0' }, {})).toEqual(['oci://docker.io/appsthatmatter/koonj-cli:0.1.0']);
    expect(releaseCandidates({}, {})).toEqual(['oci://docker.io/appsthatmatter/koonj-cli:latest']);
    expect(releaseCandidates({ release: '0.1.0' }, { KOONJ_RELEASES_URL: 'https://github.com/atmenterprise/koonj/releases' })).toEqual([
      'https://github.com/atmenterprise/koonj/releases/download/0.1.0/manifest.json',
    ]);
    expect(releaseCandidates({}, { KOONJ_RELEASES_URL: 'oci://ghcr.io/me/koonj-cli' })).toEqual(['oci://ghcr.io/me/koonj-cli:latest']);
    expect(releaseCandidates({ manifest: './m.json' }, {})).toEqual(['./m.json']);
  });

  it('installs from Docker Hub, verifying every download', async () => {
    const { tarball, manifest } = await bundle('0.1.0');
    const layers = [
      { mediaType: MEDIA_TYPES.bundle, digest: `sha256:${sha(tarball)}` },
      { mediaType: MEDIA_TYPES.manifest, digest: `sha256:${sha(manifest)}` },
    ];
    const registry = fakeRegistry({ [`sha256:${sha(tarball)}`]: tarball, [`sha256:${sha(manifest)}`]: manifest }, layers);
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input).startsWith('https://github.com/')) throw new Error('GitHub must not be contacted');
      return registry(input, init);
    };

    const found = await locateRelease(releaseCandidates({ release: '0.1.0' }, {}), fetchImpl);
    expect(found.location).toBe('oci://docker.io/appsthatmatter/koonj-cli:0.1.0');
    expect(found.manifest.version).toBe('0.1.0');

    const destination = join(dir, 'releases', '0.1.0');
    expect(await ensureBundle(found.manifest, found.location, destination, { fetchImpl })).toEqual({ source: 'downloaded' });
    expect(await readFile(join(destination, 'docker-compose.yml'), 'utf8')).toBe('name: koonj\n');
  });

  it('refuses an artifact whose bundle is not the one its manifest describes', async () => {
    const { manifest } = await bundle('0.1.0');
    const other = `sha256:${'b'.repeat(64)}`;
    const layers = [
      { mediaType: MEDIA_TYPES.bundle, digest: other },
      { mediaType: MEDIA_TYPES.manifest, digest: `sha256:${sha(manifest)}` },
    ];
    const fetchImpl = fakeRegistry({ [`sha256:${sha(manifest)}`]: manifest }, layers);
    await expect(fetchManifest('oci://docker.io/appsthatmatter/koonj-cli:0.1.0', fetchImpl)).rejects.toThrow(/does not match its manifest/);
  });

  it('refuses a manifest blob that does not match its digest', async () => {
    const layers = [
      { mediaType: MEDIA_TYPES.bundle, digest: `sha256:${'b'.repeat(64)}` },
      { mediaType: MEDIA_TYPES.manifest, digest: `sha256:${'c'.repeat(64)}` },
    ];
    const fetchImpl = fakeRegistry({ [`sha256:${'c'.repeat(64)}`]: '{"tampered":true}' }, layers);
    await expect(fetchManifest('oci://docker.io/appsthatmatter/koonj-cli:0.1.0', fetchImpl)).rejects.toThrow(/checksum/);
  });

  it('reports the first failure when no source has the release', async () => {
    const fetchImpl: FetchLike = async (input) =>
      String(input).startsWith('https://a.test/') ? new Response('', { status: 404 }) : new Response('', { status: 500 });
    const error = (await locateRelease(['https://a.test/manifest.json', 'https://b.test/manifest.json'], fetchImpl).catch((e: unknown) => e)) as Error & {
      hint?: string;
    };
    expect(error.message).toMatch(/a\.test.*HTTP 404/);
    expect(error.hint).toMatch(/Check that this Koonj version exists/);
  });
});

describe('supported bundles', () => {
  it('is declared in package.json and compiled into the CLI', async () => {
    const pkg = JSON.parse(await readFile(join(import.meta.dirname, '../../package.json'), 'utf8')) as {
      name: string;
      version: string;
      koonj: { supportedBundles: string };
    };
    // If this fails, run `node scripts/sync-build-info.mjs`.
    expect({ CLI_PACKAGE, CLI_VERSION, SUPPORTED_BUNDLES }).toEqual({ CLI_PACKAGE: pkg.name, CLI_VERSION: pkg.version, SUPPORTED_BUNDLES: pkg.koonj.supportedBundles });
  });

  it('accepts releases in range, including their pre-releases', () => {
    expect(supportsBundle('0.1.0', '>=0.1.0 <1.0.0')).toBe(true);
    expect(supportsBundle('0.9.3-rc.1', '>=0.1.0 <1.0.0')).toBe(true);
    expect(supportsBundle('1.0.0', '>=0.1.0 <1.0.0')).toBe(false);
    expect(supportsBundle('not-a-version', '>=0.1.0 <1.0.0')).toBe(false);
  });

  it('asks for a newer CLI for a newer release', () => {
    const cli = { cliVersion: '0.1.0', range: '>=0.1.0 <1.0.0' };
    expect(() => assertSupportedBundle('1.0.0', {}, cli)).toThrow(/not supported by this koonj CLI \(0\.1\.0 supports Koonj >=0\.1\.0 <1\.0\.0\)/);
    expect(() => assertSupportedBundle('1.0.0', { KOONJ_ALLOW_UNSUPPORTED: '1' }, cli)).not.toThrow();
    try {
      assertSupportedBundle('2.0.0', {}, cli);
    } catch (error) {
      expect((error as { hint?: string }).hint).toMatch(/Update the CLI/);
    }
  });
});
