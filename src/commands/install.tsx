import { Box, Text } from 'ink';
import { join } from 'node:path';
import { useEffect, useState } from 'react';
import { KoonjError } from '../core/errors.js';
import type { Deps } from '../core/ops/context.js';
import { install, type InstallConfigInput, type InstallResult } from '../core/ops/install.js';
import { suggestPort } from '../core/system/system.js';
import { readState } from '../core/state/state.js';
import { MASK } from '../core/redact.js';
import { Confirm, ErrorView, Heading, KeyValues, TaskList, useFinish, useOperation, useUi } from '../ui/components.js';
import { Wizard, type Answers } from '../ui/wizard.js';
import { answersToConfig, installQuestions, smtpPassword, type WizardDefaults } from './install-questions.js';

export interface InstallProps {
  deps: Deps;
  /** Non-interactive: install with this config, no questions. */
  preset?: InstallConfigInput;
  smtpPassword?: string;
  release?: string;
  manifest?: string;
}

export function InstallSummary({ result }: { result: InstallResult }) {
  // Passwords go to the screen only in a live terminal, never into CI or piped logs.
  const showSecrets = useUi().liveOutput;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="green" bold>
        Koonj {result.version} is running.
      </Text>
      <Box marginTop={1}>
        <KeyValues
          entries={[
            ['Console', result.uiUrl],
            ['Keycloak', `${result.keycloakUrl}/admin  (user ${result.keycloakAdminUser})`],
          ]}
        />
      </Box>
      {result.users.length > 0 && showSecrets ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Sign-in accounts</Text>
          <Text dimColor>Default passwords were replaced. Save these in a password manager.</Text>
          <Box marginTop={1}>
            <KeyValues entries={result.users.map((user) => [user.username, user.password])} />
          </Box>
        </Box>
      ) : null}
      {result.credentialsFile ? (
        <Box marginTop={showSecrets ? 0 : 1}>
          <Text dimColor>
            {showSecrets ? 'Also saved to ' : 'Sign-in accounts and their new passwords are in '}
            {result.credentialsFile} (readable only by you).
          </Text>
        </Box>
      ) : null}
      {result.warnings.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {result.warnings.map((warning) => (
            <Text key={warning} color="yellow">
              ⚠ {warning}
            </Text>
          ))}
        </Box>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>Keycloak admin password: koonj config get KEYCLOAK_ADMIN_PASSWORD --reveal</Text>
        <Text dimColor>Next: koonj open · koonj status · koonj logs -f</Text>
      </Box>
    </Box>
  );
}

function Review({ config, password, onAnswer }: { config: InstallConfigInput; password: string | undefined; onAnswer: (yes: boolean) => void }) {
  const entries: [string, string][] = [
    ['Host', config.host ?? 'localhost'],
    ['Console port', String(config.ports?.ui ?? 80)],
    ['HTTPS', config.tls ? `port ${config.ports?.uiHttps ?? 443}, ${config.tls.mode === 'both' ? 'alongside HTTP' : 'HTTP redirects to it'}` : 'no'],
    ...(config.tls?.certDir ? [['Certificate folder', config.tls.certDir] as [string, string]] : []),
    ['Data folder', config.dataDir],
    ['OpenObserve', config.observability?.enabled ? `yes (${config.observability.rootEmail})` : 'no'],
    ['Email (SMTP)', config.smtp ? `${config.smtp.host}:${config.smtp.port ?? 587}` : 'not now'],
  ];
  if (config.smtp && password) entries.push(['SMTP password', MASK]);
  if (config.fuse?.enabled) entries.push(['FUSE gateway', config.fuse.smb ? 'yes, with SMB' : 'yes']);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Review</Text>
      <Box marginLeft={2} marginY={1}>
        <KeyValues entries={entries} />
      </Box>
      <Text dimColor>Passwords for the database, Keycloak and RabbitMQ are generated for you.</Text>
      <Confirm message="Install Koonj now?" defaultYes onAnswer={onAnswer} />
    </Box>
  );
}

function Runner({ props, config, password }: { props: InstallProps; config: InstallConfigInput; password: string | undefined }) {
  const finish = useFinish();
  const { tasks, state } = useOperation((emit) =>
    install(
      {
        config,
        ...(props.release !== undefined && { release: props.release }),
        ...(props.manifest !== undefined && { manifest: props.manifest }),
        ...(password !== undefined && { smtpPassword: password }),
      },
      props.deps,
      emit,
    ),
  );
  useEffect(() => {
    if (state.status === 'done') finish(0);
    if (state.status === 'error') finish(1);
  }, [state.status, finish]);

  return (
    <Box flexDirection="column" marginTop={1}>
      <TaskList tasks={tasks} />
      {state.status === 'done' ? <InstallSummary result={state.result} /> : null}
      {state.status === 'error' ? <ErrorView error={state.error} /> : null}
    </Box>
  );
}

type Phase =
  | { name: 'loading' }
  | { name: 'already'; version: string }
  | { name: 'questions'; defaults: WizardDefaults }
  | { name: 'review'; answers: Answers; defaults: WizardDefaults }
  | { name: 'cancelled' }
  | { name: 'installing'; config: InstallConfigInput; password: string | undefined };

export function InstallCommand(props: InstallProps) {
  const { deps, preset } = props;
  const finish = useFinish();
  const [phase, setPhase] = useState<Phase>(
    preset ? { name: 'installing', config: preset, password: props.smtpPassword } : { name: 'loading' },
  );

  useEffect(() => {
    if (phase.name !== 'loading') return;
    void (async () => {
      const state = await readState(deps.paths.stateFile).catch(() => null);
      if (state) {
        setPhase({ name: 'already', version: state.version });
        return;
      }
      const uiPort = await suggestPort(80, [8080, 8000, 8888, 18080]);
      setPhase({ name: 'questions', defaults: { uiPort, dataDir: deps.paths.defaultDataDir, certDir: join(deps.paths.home, 'certs'), platform: deps.platform } });
    })();
  }, [phase.name, deps]);

  useEffect(() => {
    if (phase.name === 'cancelled') finish(1);
    if (phase.name === 'already') finish(1);
  }, [phase.name, finish]);

  return (
    <Box flexDirection="column">
      <Heading>Install Koonj</Heading>
      {phase.name === 'already' ? (
        <ErrorView
          error={new KoonjError(`Koonj ${phase.version} is already installed.`, 'Use `koonj upgrade` or `koonj config set` instead.')}
        />
      ) : null}
      {phase.name === 'questions' || phase.name === 'review' ? (
        <Wizard
          questions={installQuestions(phase.defaults)}
          onDone={(answers) => phase.name === 'questions' && setPhase({ name: 'review', answers, defaults: phase.defaults })}
        />
      ) : null}
      {phase.name === 'review' ? (
        <Review
          config={answersToConfig(phase.answers)}
          password={smtpPassword(phase.answers)}
          onAnswer={(yes) =>
            setPhase(yes ? { name: 'installing', config: answersToConfig(phase.answers), password: smtpPassword(phase.answers) } : { name: 'cancelled' })
          }
        />
      ) : null}
      {phase.name === 'cancelled' ? <Text>Nothing was installed.</Text> : null}
      {phase.name === 'installing' ? <Runner props={props} config={phase.config} password={phase.password} /> : null}
    </Box>
  );
}
