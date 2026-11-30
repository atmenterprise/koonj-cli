/**
 * Reads release bundles published as OCI artifacts (`oras push`), e.g.
 * `oci://docker.io/appsthatmatter/koonj-cli:1.2.3`. Plain HTTPS against the
 * registry API with anonymous pull tokens, so it needs neither the Docker
 * daemon nor credentials. Every blob is checked against its digest.
 */
import { createHash } from 'node:crypto';
import { KoonjError } from '../errors.js';
import type { FetchLike } from './fetch.js';

export const OCI_SCHEME = 'oci://';
/** The Docker Hub repository the koonj CD workflow publishes release bundles to. */
export const DEFAULT_OCI_REPOSITORY = 'oci://docker.io/appsthatmatter/koonj-cli';

export const MEDIA_TYPES = {
  artifact: 'application/vnd.appsthatmatter.koonj.cli-bundle.v1',
  bundle: 'application/vnd.appsthatmatter.koonj.cli-bundle.v1.tar+gzip',
  manifest: 'application/vnd.appsthatmatter.koonj.cli-manifest.v1+json',
} as const;

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

export interface OciRef {
  /** Registry API host, e.g. registry-1.docker.io. */
  host: string;
  repository: string;
  /** Tag or `sha256:` digest. */
  reference: string;
}

export function isOci(location: string): boolean {
  return location.startsWith(OCI_SCHEME);
}

/** Parses `oci://<registry>/<repository>(:<tag>|@<digest>)`; the tag defaults to latest. */
export function parseOciRef(location: string): OciRef {
  const rest = location.slice(OCI_SCHEME.length);
  const slash = rest.indexOf('/');
  if (!isOci(location) || slash <= 0) throw new KoonjError(`Not an OCI reference: ${location}`, 'Use oci://<registry>/<repository>:<tag>.');
  const registry = rest.slice(0, slash);
  let path = rest.slice(slash + 1);
  let reference = 'latest';
  const at = path.indexOf('@');
  if (at !== -1) {
    reference = path.slice(at + 1);
    path = path.slice(0, at);
  } else {
    const colon = path.lastIndexOf(':');
    if (colon !== -1) {
      reference = path.slice(colon + 1);
      path = path.slice(0, colon);
    }
  }
  if (!/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(path)) throw new KoonjError(`Invalid repository in ${location}`);
  // Docker Hub's API lives on another host, and official images sit under library/.
  const hub = registry === 'docker.io' || registry === 'index.docker.io';
  return {
    host: hub ? 'registry-1.docker.io' : registry,
    repository: hub && !path.includes('/') ? `library/${path}` : path,
    reference,
  };
}

/** The tag reference for a release version in an OCI repository (`latest` stays `latest`). */
export function ociReleaseRef(repository: string, version: string): string {
  return `${repository.replace(/[:@][^/]*$/, '')}:${version}`;
}

interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
}

/** Parses `Bearer realm="…",service="…",scope="…"`. */
function parseChallenge(header: string | null): Record<string, string> | null {
  if (!header || !/^Bearer\s/i.test(header)) return null;
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) if (match[1] && match[2] !== undefined) params[match[1]] = match[2];
  return params.realm ? params : null;
}

export class OciClient {
  private token: string | undefined;

  constructor(
    private readonly ref: OciRef,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private url(path: string): string {
    return `https://${this.ref.host}/v2/${this.ref.repository}/${path}`;
  }

  private async request(path: string, accept: string): Promise<Response> {
    const attempt = () =>
      this.fetchImpl(this.url(path), {
        redirect: 'follow',
        headers: { accept, 'user-agent': 'koonj-cli', ...(this.token && { authorization: `Bearer ${this.token}` }) },
      });
    let response = await this.wrapNetwork(attempt);
    if (response.status === 401 && !this.token) {
      await this.authenticate(response.headers.get('www-authenticate'));
      response = await this.wrapNetwork(attempt);
    }
    if (response.status === 429) {
      throw new KoonjError(`${this.ref.host} refused the download: rate limit reached.`, 'Wait a while, or sign in with `docker login` and try again.');
    }
    if (!response.ok) {
      throw new KoonjError(
        `Downloading ${this.ref.repository}:${this.ref.reference} from ${this.ref.host} failed: HTTP ${response.status}.`,
        response.status === 404 ? 'Check that this Koonj version exists.' : undefined,
      );
    }
    return response;
  }

  private async wrapNetwork(call: () => Promise<Response>): Promise<Response> {
    try {
      return await call();
    } catch (error) {
      throw new KoonjError(`Could not reach ${this.ref.host}.`, 'Check your internet connection or proxy settings.', { cause: error });
    }
  }

  /** Anonymous pull token, as `docker pull` gets for public repositories. */
  private async authenticate(header: string | null): Promise<void> {
    const challenge = parseChallenge(header);
    if (!challenge?.realm) throw new KoonjError(`${this.ref.host} asked for credentials the CLI does not have.`);
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set('service', challenge.service);
    url.searchParams.set('scope', challenge.scope ?? `repository:${this.ref.repository}:pull`);
    const response = await this.wrapNetwork(() => this.fetchImpl(url, { headers: { 'user-agent': 'koonj-cli' } }));
    if (!response.ok) throw new KoonjError(`${this.ref.host} refused an anonymous download token: HTTP ${response.status}.`);
    const body = (await response.json()) as { token?: string; access_token?: string };
    this.token = body.token ?? body.access_token;
    if (!this.token) throw new KoonjError(`${this.ref.host} returned no download token.`);
  }

  async layers(): Promise<OciDescriptor[]> {
    const response = await this.request(`manifests/${this.ref.reference}`, OCI_MANIFEST);
    const manifest = (await response.json()) as { layers?: OciDescriptor[]; artifactType?: string; config?: { mediaType?: string } };
    const type = manifest.artifactType ?? manifest.config?.mediaType;
    if (type !== MEDIA_TYPES.artifact || !Array.isArray(manifest.layers)) {
      throw new KoonjError(`${this.ref.repository}:${this.ref.reference} is not a Koonj release bundle.`);
    }
    return manifest.layers;
  }

  /** A blob's response, to be streamed; the caller verifies the digest. */
  blob(digest: string): Promise<Response> {
    return this.request(`blobs/${digest}`, '*/*');
  }

  /** A small blob read whole and verified. */
  async blobText(descriptor: OciDescriptor): Promise<string> {
    const bytes = Buffer.from(await (await this.blob(descriptor.digest)).arrayBuffer());
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== descriptor.digest) throw new KoonjError(`A download from ${this.ref.host} did not match its checksum.`, 'Try again.');
    return bytes.toString('utf8');
  }
}

/** The release manifest.json stored in an OCI bundle artifact, plus the bundle layer's digest. */
export async function fetchOciManifest(location: string, fetchImpl?: FetchLike): Promise<{ text: string; bundleDigest: string }> {
  const client = new OciClient(parseOciRef(location), fetchImpl);
  const layers = await client.layers();
  const manifest = layers.find((layer) => layer.mediaType === MEDIA_TYPES.manifest);
  const bundle = layers.find((layer) => layer.mediaType === MEDIA_TYPES.bundle);
  if (!manifest || !bundle) throw new KoonjError(`${location} is missing its manifest or bundle.`);
  return { text: await client.blobText(manifest), bundleDigest: bundle.digest };
}

/** Opens the bundle tarball of an OCI release for streaming. */
export function openOciBundle(location: string, sha256: string, fetchImpl?: FetchLike): Promise<Response> {
  return new OciClient(parseOciRef(location), fetchImpl).blob(`sha256:${sha256}`);
}
