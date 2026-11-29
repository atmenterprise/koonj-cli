import { describe, expect, it } from 'vitest';
import { formula, parseSums } from '../scripts/homebrew-formula.mjs';

const sums = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'windows-x64.exe']
  .map((target, index) => `${String(index).repeat(64)}  koonj-1.2.3-${target}`)
  .join('\n');

describe('Homebrew formula', () => {
  it('points every macOS and Linux CPU at its release binary and checksum', () => {
    const text = formula('1.2.3', parseSums(sums));
    expect(text).toContain('url "https://github.com/atmenterprise/koonj-cli/releases/download/1.2.3/koonj-1.2.3-darwin-arm64"');
    expect(text).toContain(`sha256 "${'0'.repeat(64)}"`);
    expect(text).toContain(`sha256 "${'3'.repeat(64)}"`);
    expect(text).not.toContain('windows');
    expect(text.match(/on_(arm|intel) do/g)).toHaveLength(4);
  });

  it('fails rather than publish a formula with a missing binary', () => {
    expect(() => formula('1.2.3', parseSums(sums.split('\n').slice(1).join('\n')))).toThrow(/darwin-arm64/);
  });

  it('reads sha256sum output in text and binary mode', () => {
    expect(parseSums(`${'a'.repeat(64)} *koonj-1.2.3-linux-x64\n`).get('koonj-1.2.3-linux-x64')).toBe('a'.repeat(64));
  });
});
