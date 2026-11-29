import { Box, Text, useApp } from 'ink';
import { useEffect } from 'react';
import { COMMANDS, findCommand } from './commands.js';

export interface AppProps {
  command: string | undefined;
  version: string;
}

function Header({ version }: { version: string }) {
  return (
    <Box marginBottom={1}>
      <Text bold color="cyan">
        koonj
      </Text>
      <Text dimColor> v{version}</Text>
    </Box>
  );
}

function CommandList() {
  const width = Math.max(...COMMANDS.map((command) => command.name.length)) + 2;
  return (
    <Box flexDirection="column">
      <Text bold>Commands</Text>
      {COMMANDS.map((command) => (
        <Box key={command.name}>
          <Box width={width + 2} paddingLeft={2}>
            <Text>{command.name}</Text>
          </Box>
          <Text dimColor>{command.summary}</Text>
        </Box>
      ))}
    </Box>
  );
}

/** Unmounts once the first frame is drawn, for views that have nothing to wait for. */
function useExitAfterRender() {
  const { exit } = useApp();
  useEffect(() => {
    exit();
  }, [exit]);
}

export function App({ command, version }: AppProps) {
  useExitAfterRender();
  if (command === undefined) {
    return (
      <Box flexDirection="column">
        <Header version={version} />
        <CommandList />
        <Box marginTop={1}>
          <Text dimColor>Run koonj --help for options.</Text>
        </Box>
      </Box>
    );
  }

  const known = findCommand(command);
  return (
    <Box flexDirection="column">
      <Header version={version} />
      {known ? (
        <Text color="yellow">`koonj {known.name}` is not available in this build yet.</Text>
      ) : (
        <Text color="red">Unknown command: {command}</Text>
      )}
    </Box>
  );
}

/** Exit code for a command: 0 for the overview, 2 for unknown or not-yet-implemented commands. */
export function exitCodeFor(command: string | undefined): number {
  return command === undefined ? 0 : 2;
}
