/**
 * Builds standalone `koonj` executables (no Node.js needed) with Bun.
 *
 *   bun scripts/build-binaries.ts [target…]
 *
 * Targets default to every platform we release. Run `npm run build` first:
 * this compiles dist/main.js, the same code that is published to npm.
 * Output: release/koonj-<version>-<os>-<arch>[.exe]
 */
import { mkdir } from 'node:fs/promises';
import pkg from '../package.json' with { type: 'json' };

export const TARGETS = {
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64',
  'linux-arm64': 'bun-linux-arm64',
  'linux-x64': 'bun-linux-x64',
  'windows-x64': 'bun-windows-x64',
} as const;

type Target = keyof typeof TARGETS;

const requested = (process.argv.slice(2) as Target[]).filter(Boolean);
const targets = requested.length > 0 ? requested : (Object.keys(TARGETS) as Target[]);
for (const target of targets) if (!(target in TARGETS)) throw new Error(`Unknown target ${target}; use one of ${Object.keys(TARGETS).join(', ')}`);

await mkdir('release', { recursive: true });

for (const target of targets) {
  const outfile = `release/koonj-${pkg.version}-${target}${target.startsWith('windows') ? '.exe' : ''}`;
  const result = await Bun.build({
    entrypoints: ['dist/main.js'],
    minify: true,
    compile: { target: TARGETS[target], outfile },
    define: { 'process.env.DEV': '"false"' },
    plugins: [
      {
        // Ink loads React DevTools only when DEV=true, but the bundle would still
        // need the (uninstalled) package at startup. Replace it with nothing.
        name: 'no-devtools',
        setup(build) {
          build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {};', loader: 'js' }));
        },
      },
    ],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  console.log(`built ${outfile}`);
}
