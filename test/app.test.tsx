import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { App, exitCodeFor } from '../src/app.js';

/**
 * App unmounts right after its first render (it has nothing to wait for),
 * and unmounting clears the output, so assert on the first drawn frame.
 */
function firstFrame(element: React.ReactElement): string {
  return render(element).frames[0] ?? '';
}

describe('App', () => {
  it('lists the commands when run without one', () => {
    const frame = firstFrame(<App command={undefined} version="0.1.0" />);
    expect(frame).toContain('koonj v0.1.0');
    expect(frame).toMatch(/install\s+Download, configure and start Koonj/);
    expect(exitCodeFor(undefined)).toBe(0);
  });

  it('says when a planned command is not available yet', () => {
    expect(firstFrame(<App command="install" version="0.1.0" />)).toContain(
      '`koonj install` is not available in this build yet.',
    );
    expect(exitCodeFor('install')).toBe(2);
  });

  it('rejects unknown commands', () => {
    expect(firstFrame(<App command="frobnicate" version="0.1.0" />)).toContain('Unknown command: frobnicate');
  });
});
