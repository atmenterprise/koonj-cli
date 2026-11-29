import { Box, Text } from 'ink';
import { useEffect } from 'react';
import { COMMANDS } from './commands.js';
import { useFinish } from './ui/components.js';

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

/** Shown when koonj runs without a command, or with an unknown one. */
export function Overview({ version, supports, unknown }: { version: string; supports?: string; unknown?: string }) {
  const finish = useFinish();
  useEffect(() => finish(unknown === undefined ? 0 : 2), [finish, unknown]);
  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text bold color="cyan">
          koonj
        </Text>
        <Text dimColor> v{version}</Text>
        {supports ? <Text dimColor> · installs Koonj {supports}</Text> : null}
      </Box>
      {unknown !== undefined ? (
        <Box marginBottom={1}>
          <Text color="red">Unknown command: {unknown}</Text>
        </Box>
      ) : null}
      <CommandList />
      <Box marginTop={1}>
        <Text dimColor>Run koonj --help for options.</Text>
      </Box>
    </Box>
  );
}
