#!/usr/bin/env node
/**
 * Entry point. Colour support is decided when chalk is first imported, and
 * chalk honours FORCE_COLOR and --no-color but not the NO_COLOR convention
 * (https://no-color.org), so translate it before loading the CLI.
 */
if (process.env.NO_COLOR && process.env.NO_COLOR !== '0' && process.env.FORCE_COLOR === undefined) {
  process.env.FORCE_COLOR = '0';
}

const { run } = await import('./cli.js');
await run();
