#!/usr/bin/env node
import { render } from 'ink';
import meow from 'meow';
import { App, exitCodeFor } from './app.js';
import { COMMANDS } from './commands.js';

const width = Math.max(...COMMANDS.map((command) => command.name.length)) + 4;

const cli = meow(
  `
  Usage
    $ koonj <command> [options]

  Commands
${COMMANDS.map((command) => `    ${command.name.padEnd(width)}${command.summary}`).join('\n')}

  Options
    --help       Show this help
    --version    Show the CLI version

  Environment
    KOONJ_HOME           Where Koonj is installed (default ~/.koonj)
    KOONJ_RELEASES_URL   Where release manifests are downloaded from
`,
  {
    importMeta: import.meta,
    flags: {},
  },
);

const [command] = cli.input;
const { waitUntilExit } = render(<App command={command} version={cli.pkg.version ?? '0.0.0'} />);
await waitUntilExit();
process.exitCode = exitCodeFor(command);
