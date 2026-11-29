#!/usr/bin/env node
/**
 * Writes src/build-info.ts from package.json, so the version and the
 * supported bundle range are compiled in (standalone binaries have no
 * package.json to read). Runs on `npm version`; a test fails if it is stale.
 */
import { readFile, writeFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const range = pkg.koonj?.supportedBundles;
if (!range) throw new Error('package.json must declare koonj.supportedBundles');

await writeFile(
  new URL('../src/build-info.ts', import.meta.url),
  `// Generated from package.json by scripts/sync-build-info.mjs. Do not edit.

export const CLI_PACKAGE = ${JSON.stringify(pkg.name)};
export const CLI_VERSION = ${JSON.stringify(pkg.version)};
/** Koonj release (bundle) versions this CLI can install and upgrade to, as a semver range. */
export const SUPPORTED_BUNDLES = ${JSON.stringify(range)};
`,
);
