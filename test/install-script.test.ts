import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '../scripts/install.sh');
const target = `${process.platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'koonj-installer-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A release directory with a stand-in binary that prints its version. */
function fakeRelease(tamper = false): string {
  const release = join(dir, 'release');
  const file = `koonj-0.1.0-${target}`;
  spawnSync('mkdir', ['-p', release]);
  writeFileSync(join(release, file), '#!/bin/sh\necho 0.1.0\n');
  chmodSync(join(release, file), 0o755);
  const sum = createHash('sha256').update(readFileSync(join(release, file))).digest('hex');
  writeFileSync(join(release, 'SHA256SUMS.txt'), `${tamper ? '0'.repeat(64) : sum}  ${file}\n`);
  return pathToFileURL(release).href;
}

function install(base: string) {
  return spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { ...process.env, KOONJ_VERSION: '0.1.0', KOONJ_DOWNLOAD_BASE: base, KOONJ_INSTALL_DIR: join(dir, 'bin') },
  });
}

// Generous timeout: macOS scans each new executable on its first run, which is slow under load.
describe.skipIf(process.platform === 'win32')('install.sh', { timeout: 60_000 }, () => {
  it('installs the verified binary for this platform', () => {
    const result = install(fakeRelease());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`Installed koonj 0.1.0 to ${join(dir, 'bin', 'koonj')}`);
    expect(spawnSync(join(dir, 'bin', 'koonj'), ['--version'], { encoding: 'utf8' }).stdout.trim()).toBe('0.1.0');
  });

  it('refuses a binary that does not match SHA256SUMS.txt', () => {
    const result = install(fakeRelease(true));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Checksum mismatch/);
    expect(spawnSync('ls', [join(dir, 'bin')]).status).not.toBe(0);
  });
});
