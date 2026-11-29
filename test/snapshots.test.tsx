/**
 * Snapshots of what users see. Colours are stripped so snapshots are the
 * same locally and in CI (where colour support is detected differently).
 * Review changes with `npx vitest -u` only when the new output is intended.
 */
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink-testing-library';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { Overview } from '../src/app.js';
import { CheckList } from '../src/commands/doctor.js';
import { InstallSummary } from '../src/commands/install.js';
import { StatusView } from '../src/commands/stack.js';
import { KoonjConfigSchema } from '../src/core/config/schema.js';
import { KoonjError } from '../src/core/errors.js';
import type { InstallResult } from '../src/core/ops/install.js';
import type { StackStatus } from '../src/core/ops/lifecycle.js';
import type { TaskEvent } from '../src/core/tasks.js';
import { ErrorView, TaskList, UiProvider, tasksStateReducer, type Tasks } from '../src/ui/components.js';

const LIVE = { liveOutput: true, canPrompt: true };
const CI = { liveOutput: false, canPrompt: false };

function frame(element: ReactElement, ui = LIVE): string {
  const { lastFrame, unmount } = render(<UiProvider value={ui}>{element}</UiProvider>);
  const output = stripVTControlCharacters(lastFrame() ?? '');
  unmount();
  return output.replace(/[ \t]+$/gm, '');
}

const events: TaskEvent[] = [
  { type: 'start', id: 'manifest', label: 'Find the Koonj release' },
  { type: 'done', id: 'manifest', detail: 'version 0.1.0' },
  { type: 'start', id: 'pull', label: 'Download the container images' },
  { type: 'progress', id: 'pull', detail: '3/6 images', fraction: 0.5 },
  { type: 'done', id: 'pull', detail: '6 images' },
  { type: 'start', id: 'fuse', label: 'Start the FUSE gateway' },
  { type: 'skip', id: 'fuse', detail: 'not enabled' },
  { type: 'start', id: 'users', label: 'Secure the sign-in accounts' },
  { type: 'warn', id: 'users', detail: 'viewer@appsthatmatter.uk was changed by hand; left as it is' },
  { type: 'start', id: 'start', label: 'Start Koonj' },
  { type: 'fail', id: 'start', error: 'keycloak is unhealthy.' },
];
const tasks = events.reduce<Tasks>(tasksStateReducer, { rows: [], log: [] });

const config = KoonjConfigSchema.parse({ version: '0.1.0', host: 'koonj.lan', ports: { ui: 8080 }, dataDir: '/srv/koonj/data' });
const result: InstallResult = {
  config,
  version: '0.1.0',
  uiUrl: 'http://koonj.lan:8080',
  keycloakUrl: 'http://koonj.lan:8180',
  users: [
    { username: 'admin@appsthatmatter.uk', password: 'Fq2-example-password' },
    { username: 'viewer@appsthatmatter.uk', password: 'Zt9-example-password' },
  ],
  credentialsFile: '/home/me/.koonj/initial-credentials.txt',
  keycloakAdminUser: 'admin',
  warnings: ['Docker has 5.8 GB of memory; 6 GB or more is recommended.'],
};

const status: StackStatus = {
  version: '0.1.0',
  overall: 'degraded',
  services: [
    { service: 'postgres', state: 'running', health: 'healthy', status: 'Up 2 minutes (healthy)' },
    { service: 'keycloak', state: 'running', health: 'unhealthy', status: 'Up 2 minutes (unhealthy)' },
    { service: 'koonj-server', state: 'exited', health: '', status: 'Exited (1) 1 minute ago' },
    { service: 'koonj-ui', state: 'not created', health: '', status: '' },
  ],
  urls: { console: 'http://koonj.lan:8080', keycloak: 'http://koonj.lan:8180' },
};

describe('snapshots', { timeout: 30_000 }, () => {
  it('task list in a terminal', () => {
    expect(frame(<TaskList tasks={tasks} />)).toMatchSnapshot();
  });

  it('task list in CI', () => {
    expect(frame(<TaskList tasks={tasks} />, CI)).toMatchSnapshot();
  });

  it('error with log lines and a hint', () => {
    const error = new KoonjError('keycloak is unhealthy.', 'PostgreSQL rejected the password for "keycloak".', {
      details: ['From the keycloak log:', '  ERROR: FATAL: password authentication failed for user "keycloak"'],
    });
    expect(frame(<ErrorView error={error} />)).toMatchSnapshot();
  });

  it('doctor checks', () => {
    expect(
      frame(
        <CheckList
          checks={[
            { id: 'docker-daemon', status: 'pass', message: 'Docker Engine 29.9.3 is running' },
            { id: 'memory', status: 'warn', message: 'Docker has 5.8 GB of memory; 6 GB or more is recommended.' },
            { id: 'port-ui', status: 'fail', message: 'Port 80 is in use.', hint: 'Choose another port with --ui-port.' },
          ]}
        />,
      ),
    ).toMatchSnapshot();
  });

  it('install summary in a terminal shows the new passwords once', () => {
    const output = frame(<InstallSummary result={result} />);
    expect(output).toContain('Fq2-example-password');
    expect(output).toMatchSnapshot();
  });

  it('install summary in CI never prints passwords', () => {
    const output = frame(<InstallSummary result={result} />, CI);
    expect(output).not.toContain('example-password');
    expect(output).toMatchSnapshot();
  });

  it('status', () => {
    expect(frame(<StatusView status={status} />)).toMatchSnapshot();
  });

  it('overview', () => {
    expect(frame(<Overview version="0.1.0" supports=">=0.1.0 <1.0.0" />)).toMatchSnapshot();
  });
});
