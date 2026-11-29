import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEnv, envToRecord, formatValue, parseEnv, serializeEnv } from '../../../src/core/config/envfile.js';

const template = readFileSync(join(import.meta.dirname, '../../fixtures/env.example'), 'utf8');

describe('parseEnv / serializeEnv', () => {
  it('round-trips the bundle .env.example byte for byte', () => {
    expect(serializeEnv(parseEnv(template))).toBe(template);
  });

  it('reads values without their inline comments', () => {
    const env = envToRecord(parseEnv(template));
    expect(env.KOONJ_DB_PASSWORD).toBe('CHANGE_ME_koonj_db_password');
    expect(env.KOONJ_KEYCLOAK_EXTERNAL_URL).toBe('http://localhost:8180');
    expect(env.KOONJ_PUBLIC_UI_URL).toBe('');
  });

  it('handles quoting, export prefixes and duplicate keys', () => {
    const doc = parseEnv(
      [
        "A='literal ${X} # not a comment'",
        'B="esc \\" \\n" # note',
        'export C=plain',
        'D=one',
        'D=two',
        '# E=commented-out',
        'F=a#b',
      ].join('\n'),
    );
    expect(envToRecord(doc)).toEqual({
      A: 'literal ${X} # not a comment',
      B: 'esc " \n',
      C: 'plain',
      D: 'two',
      F: 'a#b',
    });
  });
});

describe('formatValue', () => {
  it.each([
    ['', ''],
    ['abc-_.123', 'abc-_.123'],
    ['http://localhost:8180', 'http://localhost:8180'],
    ['Basic dXNlcjpwYXNz', "'Basic dXNlcjpwYXNz'"],
    ['has $dollar', "'has $dollar'"],
    ['hash#tag', "'hash#tag'"],
    ["it's", '"it\'s"'],
  ])('formats %j as %s', (value, expected) => {
    expect(formatValue(value)).toBe(expected);
  });

  it('rejects values Compose cannot represent', () => {
    expect(() => formatValue('a\nb')).toThrow(/line breaks/);
    expect(() => formatValue(`it's $x`)).toThrow(/single quote/);
  });

  it('formats values that parse back to themselves', () => {
    for (const value of ['p@ss word #1 ${NOPE}', "it's", 'Basic abc==', 'x"y']) {
      expect(envToRecord(parseEnv(`K=${formatValue(value)}`)).K).toBe(value);
    }
  });
});

describe('applyEnv', () => {
  it('replaces values in place and keeps inline comments', () => {
    const out = serializeEnv(applyEnv(parseEnv(template), { KOONJ_DB_PASSWORD: 'secret123456' }));
    expect(out).toContain('KOONJ_DB_PASSWORD=secret123456       # REQUIRED\n');
    expect(out.split('\n')).toHaveLength(template.split('\n').length);
  });

  it('appends unknown keys once, under a marker comment', () => {
    const first = applyEnv(parseEnv('A=1\n'), { B: '2' });
    const second = applyEnv(first, { C: '3' });
    expect(serializeEnv(second)).toBe('A=1\n\n# ── Added by the koonj CLI ──\nB=2\nC=3\n');
  });

  it('does not mutate the input document', () => {
    const doc = parseEnv('A=1\n');
    applyEnv(doc, { A: '2', B: '3' });
    expect(serializeEnv(doc)).toBe('A=1\n');
  });
});
