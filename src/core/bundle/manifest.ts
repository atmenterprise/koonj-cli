import { z } from 'zod';
import { KoonjError } from '../errors.js';

/**
 * Release manifest published next to each CLI bundle as `manifest.json`.
 * Mirrors the document built by the "Generate CLI Bundle Manifest" step in
 * koonj/.github/workflows/cd.yml — change both together.
 */
export const MANIFEST_SCHEMA_VERSION = 1;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase hex SHA-256');
const Semverish = z.string().regex(/^\d+\.\d+\.\d+/, 'expected a version like 1.2.3');

const ImageSchema = z.object({
  repository: z.string().min(1),
  tag: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  reference: z.string().min(1),
  platforms: z.array(z.string()).default([]),
});

export const KOONJ_IMAGES = ['koonj-server', 'koonj-notification-worker', 'koonj-ui', 'koonj-fuse'] as const;

export const ManifestSchema = z.object({
  schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION),
  name: z.literal('koonj'),
  version: z.string().min(1),
  releaseTag: z.string().min(1),
  createdAt: z.string().min(1),
  source: z.object({ repository: z.string(), commit: z.string() }).partial().optional(),
  bundle: z.object({
    file: z.string().min(1),
    url: z.string().min(1),
    rootDirectory: z.string().min(1),
    format: z.literal('tar.gz'),
    size: z.number().int().positive(),
    sha256: Sha256,
  }),
  requirements: z.object({
    docker: z.object({ minimumVersion: Semverish }),
    compose: z.object({ minimumVersion: Semverish }),
  }),
  images: z.record(z.string(), ImageSchema),
});

export type Manifest = z.infer<typeof ManifestSchema>;
export type ManifestImage = z.infer<typeof ImageSchema>;

export function parseManifest(json: unknown, source: string): Manifest {
  if (
    typeof json === 'object' &&
    json !== null &&
    typeof (json as { schemaVersion?: unknown }).schemaVersion === 'number' &&
    (json as { schemaVersion: number }).schemaVersion > MANIFEST_SCHEMA_VERSION
  ) {
    throw new KoonjError(
      `The release manifest at ${source} uses a newer format than this CLI understands.`,
      'Update the koonj CLI: npm install -g koonj@latest',
    );
  }
  const result = ManifestSchema.safeParse(json);
  if (!result.success) {
    throw new KoonjError(`The release manifest at ${source} is invalid:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
