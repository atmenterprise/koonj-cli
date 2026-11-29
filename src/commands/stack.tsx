import { Select } from '@inkjs/ui';
import { Box, Text } from 'ink';
import { useCallback, useEffect, useState } from 'react';
import { uiUrl } from '../core/config/derive.js';
import { KoonjError } from '../core/errors.js';
import { backup, inspectBackup, listBackups, restore, type BackupInfo } from '../core/ops/backup.js';
import { applyConfig, getConfig, setConfig } from '../core/ops/configure.js';
import { notInstalled, type Deps } from '../core/ops/context.js';
import { readState } from '../core/state/state.js';
import { restart, start, status, stop, uninstall, type StackStatus } from '../core/ops/lifecycle.js';
import { targetManifest, upgrade, UpgradeFailedError, type UpgradeOptions } from '../core/ops/upgrade.js';
import { task, type Emit } from '../core/tasks.js';
import { Confirm, ErrorView, Heading, KeyValues, TaskList, useFinish, useOperation, useOperationWithExit, useTasks } from '../ui/components.js';

// ── start / stop / restart ────────────────────────────────────────────────────

export function LifecycleCommand({ deps, action }: { deps: Deps; action: 'start' | 'stop' | 'restart' }) {
  const { tasks, state } = useOperationWithExit(async (emit) => {
    if (action === 'stop') {
      await stop(deps, emit);
      return null;
    }
    const install = await (action === 'start' ? start : restart)(deps, emit);
    return uiUrl(install.config);
  });
  return (
    <Box flexDirection="column">
      <TaskList tasks={tasks} />
      {state.status === 'done' && state.result ? (
        <Box marginTop={1}>
          <Text>
            Koonj is running at <Text color="cyan">{state.result}</Text>
          </Text>
        </Box>
      ) : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}

// ── status ────────────────────────────────────────────────────────────────────

const OVERALL_COLOR = { running: 'green', starting: 'yellow', degraded: 'red', stopped: 'gray' } as const;

function healthColor(state: string, health: string): string {
  if (health === 'unhealthy' || state === 'exited' || state === 'dead' || state === 'restarting') return 'red';
  if (health === 'starting' || state === 'not created') return 'yellow';
  return state === 'running' ? 'green' : 'gray';
}

export function StatusView({ status: result }: { status: StackStatus }) {
  const width = Math.max(...result.services.map((service) => service.service.length)) + 2;
  return (
    <Box flexDirection="column">
      <Text>
        Koonj {result.version} is <Text color={OVERALL_COLOR[result.overall]}>{result.overall}</Text>
      </Text>
      <Box flexDirection="column" marginY={1}>
        {result.services.map((service) => (
          <Box key={service.service}>
            <Box width={width}>
              <Text>{service.service}</Text>
            </Box>
            <Text color={healthColor(service.state, service.health)}>
              {service.state}
              {service.health ? ` (${service.health})` : ''}
            </Text>
          </Box>
        ))}
      </Box>
      <KeyValues
        entries={[
          ['Console', result.urls.console],
          ['Keycloak', result.urls.keycloak],
          ...(result.urls.openobserve ? ([['OpenObserve', result.urls.openobserve]] as [string, string][]) : []),
        ]}
      />
    </Box>
  );
}

export function StatusCommand({ deps }: { deps: Deps }) {
  const { state } = useOperation(() => status(deps));
  const finish = useFinish();
  useEffect(() => {
    if (state.status === 'done') finish(state.result.overall === 'running' ? 0 : 3);
    if (state.status === 'error') finish(1);
  }, [state, finish]);
  return (
    <Box flexDirection="column">
      {state.status === 'done' ? <StatusView status={state.result} /> : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}

// ── config ────────────────────────────────────────────────────────────────────

export function ConfigGetCommand({ deps, keyName, reveal }: { deps: Deps; keyName?: string; reveal: boolean }) {
  const { state } = useOperationWithExit(() => getConfig(deps, keyName, reveal));
  if (state.status === 'error') return <ErrorView error={state.error} />;
  if (state.status !== 'done') return null;
  if (keyName && state.result.length === 1) return <Text>{state.result[0]?.value}</Text>;
  return <KeyValues entries={state.result.map((entry) => [entry.key, entry.value])} />;
}

export function ConfigSetCommand({ deps, keyName, value, apply }: { deps: Deps; keyName: string; value: string; apply: boolean }) {
  const { tasks, state } = useOperationWithExit(async (emit) => {
    const result = await task(emit, 'set', `Save ${keyName}`, () => setConfig(deps, keyName, value));
    if (apply) await applyConfig(deps, emit);
    return result;
  });
  return (
    <Box flexDirection="column">
      <TaskList tasks={tasks} />
      {state.status === 'done' && !apply ? <Text dimColor>Run `koonj start` to apply the change.</Text> : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}

// ── upgrade ───────────────────────────────────────────────────────────────────

type UpgradePhase =
  | { name: 'checking' }
  | { name: 'confirm'; from: string; to: string }
  | { name: 'running' }
  | { name: 'rollback?'; error: UpgradeFailedError }
  | { name: 'rolling-back'; error: UpgradeFailedError }
  | { name: 'finished'; code: number; message?: string };

export function UpgradeCommand({ deps, options, yes }: { deps: Deps; options: UpgradeOptions; yes: boolean }) {
  const [tasks, emit] = useTasks();
  const [phase, setPhase] = useState<UpgradePhase>({ name: 'checking' });
  const [target, setTarget] = useState<Awaited<ReturnType<typeof targetManifest>>>();
  const [error, setError] = useState<unknown>();
  const finish = useFinish();

  useEffect(() => {
    if (phase.name !== 'checking') return;
    void (async () => {
      try {
        const [found, current] = await Promise.all([targetManifest(options, deps), readState(deps.paths.stateFile)]);
        if (!current) throw notInstalled();
        setTarget(found);
        const from = current.version;
        if (found.manifest.version === from && !options.force) {
          setPhase({ name: 'finished', code: 0, message: `Koonj ${from} is already the latest version.` });
        } else {
          setPhase(yes ? { name: 'running' } : { name: 'confirm', from, to: found.manifest.version });
        }
      } catch (caught) {
        setError(caught);
        setPhase({ name: 'finished', code: 1 });
      }
    })();
  }, [phase.name, options, deps, yes]);

  useEffect(() => {
    if (phase.name !== 'running' || !target) return;
    void upgrade(options, deps, emit, target).then(
      (result) =>
        setPhase({
          name: 'finished',
          code: 0,
          message: result.status === 'upgraded' ? `Koonj is now on ${result.to}.` : `Koonj ${result.version} is up to date.`,
        }),
      (caught: unknown) => {
        if (caught instanceof UpgradeFailedError) setPhase(yes ? { name: 'rolling-back', error: caught } : { name: 'rollback?', error: caught });
        else {
          setError(caught);
          setPhase({ name: 'finished', code: 1 });
        }
      },
    );
  }, [phase.name, target, options, deps, emit, yes]);

  useEffect(() => {
    if (phase.name !== 'rolling-back') return;
    const failed = phase.error;
    void failed.rollback(emit as Emit).then(
      () => {
        setError(failed);
        setPhase({ name: 'finished', code: 1, message: `Rolled back to Koonj ${failed.from}.` });
      },
      (caught: unknown) => {
        setError(caught);
        setPhase({ name: 'finished', code: 1 });
      },
    );
  }, [phase, emit]);

  useEffect(() => {
    if (phase.name === 'finished') finish(phase.code);
  }, [phase, finish]);

  return (
    <Box flexDirection="column">
      <Heading>Upgrade Koonj</Heading>
      {phase.name === 'checking' ? <Text dimColor>Looking for the release…</Text> : null}
      {phase.name === 'confirm' ? (
        <Confirm
          message={`Upgrade Koonj ${phase.from} → ${phase.to}? A backup is taken first.`}
          defaultYes
          onAnswer={(ok) => setPhase(ok ? { name: 'running' } : { name: 'finished', code: 1, message: 'Nothing was changed.' })}
        />
      ) : null}
      <TaskList tasks={tasks} />
      {phase.name === 'rollback?' ? (
        <Box flexDirection="column" marginTop={1}>
          <ErrorView error={phase.error} />
          <Confirm
            message={`Roll back to Koonj ${phase.error.from}?`}
            defaultYes
            onAnswer={(ok) => {
              if (ok) setPhase({ name: 'rolling-back', error: phase.error });
              else {
                setError(phase.error);
                setPhase({ name: 'finished', code: 1, message: 'Left the new version in place. Fix the problem, then run `koonj start`.' });
              }
            }}
          />
        </Box>
      ) : null}
      {phase.name === 'finished' && error ? <ErrorView error={error} /> : null}
      {phase.name === 'finished' && phase.message ? (
        <Box marginTop={1}>
          <Text color={phase.code === 0 ? 'green' : 'yellow'}>{phase.message}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

// ── backup / restore ──────────────────────────────────────────────────────────

export function BackupCommand({ deps }: { deps: Deps }) {
  const { tasks, state } = useOperationWithExit((emit) => backup(deps, emit));
  return (
    <Box flexDirection="column">
      <TaskList tasks={tasks} />
      {state.status === 'done' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color="green">Backup written to {state.result.file}</Text>
          <Text dimColor>It contains your passwords. Keep it somewhere safe.</Text>
        </Box>
      ) : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}

type RestorePhase =
  | { name: 'loading' }
  | { name: 'choose'; files: string[] }
  | { name: 'confirm'; file: string; info: BackupInfo }
  | { name: 'restoring'; file: string }
  | { name: 'finished'; code: number; message?: string; error?: unknown };

export function RestoreCommand({ deps, file, yes }: { deps: Deps; file?: string; yes: boolean }) {
  const [phase, setPhase] = useState<RestorePhase>({ name: 'loading' });
  const [tasks, emit] = useTasks();
  const finish = useFinish();

  const pick = useCallback(
    (chosen: string) => {
      inspectBackup(chosen).then(
        (info) => setPhase(yes ? { name: 'restoring', file: chosen } : { name: 'confirm', file: chosen, info }),
        (error: unknown) => setPhase({ name: 'finished', code: 1, error }),
      );
    },
    [yes],
  );

  useEffect(() => {
    if (phase.name !== 'loading') return;
    if (file) {
      pick(file);
      return;
    }
    void listBackups(deps).then((files) => {
      if (files.length === 0) setPhase({ name: 'finished', code: 1, error: new KoonjError('No backups found.', 'Create one with `koonj backup`.') });
      else setPhase({ name: 'choose', files });
    });
  }, [phase.name, file, deps, pick]);

  const restoring = phase.name === 'restoring' ? phase.file : null;
  useEffect(() => {
    if (restoring === null) return;
    restore(restoring, deps, emit).then(
      () => setPhase({ name: 'finished', code: 0, message: 'Restore complete.' }),
      (error: unknown) => setPhase({ name: 'finished', code: 1, error }),
    );
  }, [restoring, deps, emit]);

  useEffect(() => {
    if (phase.name === 'finished') finish(phase.code);
  }, [phase, finish]);

  return (
    <Box flexDirection="column">
      <Heading>Restore Koonj</Heading>
      {phase.name === 'choose' ? (
        <Box flexDirection="column">
          <Text bold>Choose a backup</Text>
          <Select options={phase.files.map((path) => ({ label: path, value: path }))} onChange={pick} />
        </Box>
      ) : null}
      {phase.name === 'confirm' ? (
        <Box flexDirection="column">
          <KeyValues entries={[['Backup', phase.file], ['Koonj version', phase.info.version], ['Taken', phase.info.createdAt]]} />
          <Box marginTop={1}>
            <Confirm
              message={<Text color="yellow">Replace the current catalog and accounts with this backup?</Text>}
              onAnswer={(ok) => setPhase(ok ? { name: 'restoring', file: phase.file } : { name: 'finished', code: 1, message: 'Nothing was changed.' })}
            />
          </Box>
        </Box>
      ) : null}
      <TaskList tasks={tasks} />
      {phase.name === 'finished' && phase.error ? <ErrorView error={phase.error} /> : null}
      {phase.name === 'finished' && phase.message ? (
        <Box marginTop={1}>
          <Text color={phase.code === 0 ? 'green' : 'yellow'}>{phase.message}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

// ── uninstall ─────────────────────────────────────────────────────────────────

export function UninstallCommand({ deps, purge, yes }: { deps: Deps; purge: boolean; yes: boolean }) {
  const [confirmed, setConfirmed] = useState<boolean | null>(yes ? true : null);
  const finish = useFinish();
  const { tasks, state } = useOperation((emit) => uninstall(deps, emit, { purge }), confirmed === true);

  useEffect(() => {
    if (confirmed === false) finish(1);
    if (state.status === 'done') finish(0);
    if (state.status === 'error') finish(1);
  }, [confirmed, state.status, finish]);

  return (
    <Box flexDirection="column">
      <Heading>Uninstall Koonj</Heading>
      {confirmed === null ? (
        <Confirm
          message={
            purge ? (
              <Text color="red">Remove Koonj and permanently delete its database, accounts and settings?</Text>
            ) : (
              'Remove the Koonj containers? Your data and settings are kept for a later reinstall.'
            )
          }
          onAnswer={setConfirmed}
        />
      ) : null}
      {confirmed === false ? <Text>Nothing was changed.</Text> : null}
      <TaskList tasks={tasks} />
      {state.status === 'done' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color="green">Removed: {state.result.removed.join(', ')}</Text>
          <Text dimColor>Kept: {state.result.kept.join('; ')}</Text>
        </Box>
      ) : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}
