import { describe, expect, it } from 'vitest';
import { envToRecord, parseEnv, serializeEnv } from '../../../src/core/config/envfile.js';
import { mergeEnv } from '../../../src/core/config/merge.js';

const base = { KOONJ_VERSION: '1.0.0', LOG: 'INFO', WORKERS: '2', OLD: 'x', OLD_CUSTOM: 'a' };
const theirs = parseEnv(['# new template', 'KOONJ_VERSION=1.1.0', 'LOG=INFO', 'WORKERS=4  # more by default', 'NEW=yes'].join('\n'));

describe('mergeEnv', () => {
  it('keeps customised values, follows new defaults, and adds new keys', () => {
    const ours = parseEnv(['KOONJ_VERSION=1.0.0', 'LOG=DEBUG', 'WORKERS=2', 'OLD=x', 'OLD_CUSTOM=b', 'MINE=1'].join('\n'));
    const merged = mergeEnv(base, ours, theirs);
    expect(envToRecord(merged.doc)).toEqual({
      KOONJ_VERSION: '1.1.0', // untouched default follows the new release
      LOG: 'DEBUG', // customised value wins
      WORKERS: '4', // untouched default follows the new default
      NEW: 'yes',
      OLD_CUSTOM: 'b', // customised but dropped upstream: kept
      MINE: '1', // user-added key: kept
    });
    expect(merged.added).toEqual(['NEW']);
    expect(merged.obsolete).toEqual(['OLD_CUSTOM']);
    expect(merged.keptCustomised).toEqual([]);
  });

  it('reports a customised value that hides a changed default', () => {
    const ours = parseEnv('WORKERS=8');
    expect(mergeEnv(base, ours, theirs).keptCustomised).toEqual(['WORKERS']);
  });

  it("keeps the new template's comments and layout", () => {
    const merged = mergeEnv(base, parseEnv('LOG=INFO'), theirs);
    expect(serializeEnv(merged.doc)).toBe('# new template\nKOONJ_VERSION=1.1.0\nLOG=INFO\nWORKERS=4  # more by default\nNEW=yes\n');
  });

  it('treats every value as customised when the old template is unknown', () => {
    const merged = mergeEnv({}, parseEnv('WORKERS=2'), theirs);
    expect(envToRecord(merged.doc).WORKERS).toBe('2');
  });
});
