import semver from 'semver';
import { CLI_PACKAGE, CLI_VERSION, SUPPORTED_BUNDLES } from '../build-info.js';
import { KoonjError } from './errors.js';

export interface Compatibility {
  cliVersion: string;
  range: string;
}

export const THIS_CLI: Compatibility = { cliVersion: CLI_VERSION, range: SUPPORTED_BUNDLES };

/** Whether this CLI knows how to install a release. Pre-releases of a supported version count. */
export function supportsBundle(version: string, range: string = SUPPORTED_BUNDLES): boolean {
  const parsed = semver.valid(version) ?? semver.valid(semver.coerce(version));
  return parsed !== null && semver.satisfies(parsed, range, { includePrerelease: true });
}

/**
 * Refuses a release outside the range this CLI was built and tested for:
 * a newer bundle may need settings or steps this CLI does not know about.
 * KOONJ_ALLOW_UNSUPPORTED=1 overrides, for testing release candidates.
 */
export function assertSupportedBundle(version: string, env: NodeJS.ProcessEnv = process.env, cli: Compatibility = THIS_CLI): void {
  if (supportsBundle(version, cli.range) || env.KOONJ_ALLOW_UNSUPPORTED === '1') return;
  const newer = semver.valid(semver.coerce(version)) !== null && semver.gtr(semver.coerce(version)!, cli.range);
  throw new KoonjError(
    `Koonj ${version} is not supported by this koonj CLI (${cli.cliVersion} supports Koonj ${cli.range}).`,
    newer
      ? `Update the CLI (run its install script again, or npm install -g ${CLI_PACKAGE}), or pick a supported release with --release <version>.`
      : 'Pick a supported release with --release <version>.',
  );
}
