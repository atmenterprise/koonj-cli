import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { koonjHome, koonjPaths } from '../../../src/core/state/paths.js';
import { readState, writeState } from '../../../src/core/state/state.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'koonj-state-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('paths', () => {
  it('defaults to ~/.koonj and honours KOONJ_HOME', () => {
    expect(koonjHome({}, '/home/u')).toBe(join('/home/u', '.koonj'));
    expect(koonjHome({ KOONJ_HOME: '/opt/koonj' }, '/home/u')).toBe(resolve('/opt/koonj'));
  });

  it('lays out the install directory', () => {
    const paths = koonjPaths('/opt/koonj');
    expect(paths.envFile).toBe(join('/opt/koonj', 'deployment', '.env'));
    expect(paths.release('1.2.3')).toBe(join('/opt/koonj', 'releases', '1.2.3'));
    expect(() => paths.release('../etc')).toThrow(/Invalid version/);
  });
});

describe('state', () => {
  it('is null before the first install', async () => {
    expect(await readState(join(dir, 'koonj.json'))).toBeNull();
  });

  it('round-trips, filling in config defaults', async () => {
    const file = join(dir, 'koonj.json');
    const now = new Date().toISOString();
    const written = await writeState(file, {
      schemaVersion: 1,
      version: '1.2.3',
      installedAt: now,
      updatedAt: now,
      config: { version: '1.2.3', dataDir: '/srv/koonj/data' },
    });
    expect(written.config.ports.ui).toBe(80);
    expect(await readState(file)).toEqual(written);
  });

  it('explains a corrupt state file', async () => {
    const file = join(dir, 'koonj.json');
    await writeFile(file, '{ nope');
    await expect(readState(file)).rejects.toThrow(/not valid JSON/);
    await writeFile(file, JSON.stringify({ schemaVersion: 1 }));
    await expect(readState(file)).rejects.toThrow(/is invalid/);
  });
});
