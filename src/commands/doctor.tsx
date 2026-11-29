import { Box, Text } from 'ink';
import { isRunning, type Deps } from '../core/ops/context.js';
import { failures, runDoctor, type Check } from '../core/ops/doctor.js';
import { readState } from '../core/state/state.js';
import { composeFor } from '../core/ops/context.js';
import { ErrorView, Heading, useFinish, useOperation } from '../ui/components.js';
import { useEffect } from 'react';

const SYMBOL = { pass: ['✔', 'green'], warn: ['⚠', 'yellow'], fail: ['✖', 'red'] } as const;

export function CheckList({ checks }: { checks: readonly Check[] }) {
  return (
    <Box flexDirection="column">
      {checks.map((check) => (
        <Box key={check.id} flexDirection="column">
          <Text>
            <Text color={SYMBOL[check.status][1]}>{SYMBOL[check.status][0]}</Text> {check.message}
          </Text>
          {check.hint && check.status !== 'pass' ? (
            <Box marginLeft={2}>
              <Text dimColor>{check.hint}</Text>
            </Box>
          ) : null}
        </Box>
      ))}
    </Box>
  );
}

export async function doctorChecks(deps: Deps): Promise<Check[]> {
  const state = await readState(deps.paths.stateFile).catch(() => null);
  if (!state) return runDoctor(deps);
  const running = await isRunning(composeFor(state.config, deps));
  return runDoctor(deps, { config: state.config, stackRunning: running });
}

export function DoctorCommand({ deps }: { deps: Deps }) {
  const { state } = useOperation(() => doctorChecks(deps));
  const finish = useFinish();
  const failed = state.status === 'done' ? failures(state.result).length : 0;

  useEffect(() => {
    if (state.status === 'done') finish(failed > 0 ? 1 : 0);
    if (state.status === 'error') finish(1);
  }, [state.status, failed, finish]);

  return (
    <Box flexDirection="column">
      <Heading>Checking this machine for Koonj</Heading>
      {state.status === 'running' ? <Text dimColor>Checking…</Text> : null}
      {state.status === 'done' ? (
        <>
          <CheckList checks={state.result} />
          <Box marginTop={1}>
            {failed > 0 ? (
              <Text color="red">{failed === 1 ? '1 problem needs' : `${failed} problems need`} fixing before Koonj can run.</Text>
            ) : (
              <Text color="green">This machine is ready for Koonj.</Text>
            )}
          </Box>
        </>
      ) : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}
