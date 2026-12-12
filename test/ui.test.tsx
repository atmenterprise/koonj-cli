import { join } from 'node:path';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { Overview } from '../src/app.js';
import { answersToConfig, expandPath, installQuestions, presetTls, smtpPassword } from '../src/commands/install-questions.js';
import { Wizard, nextQuestion, type Question } from '../src/ui/wizard.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
const ENTER = '\r';

describe('Overview', () => {
  it('lists the commands, and flags unknown ones', () => {
    const frame = render(<Overview version="0.1.0" unknown="frobnicate" />).frames[0] ?? '';
    expect(frame).toContain('koonj v0.1.0');
    expect(frame).toContain('Unknown command: frobnicate');
    expect(frame).toMatch(/install\s+Download, configure and start Koonj/);
  });
});

describe('install questions', () => {
  const defaults = { uiPort: 8080, dataDir: '/home/u/.koonj/data', certDir: '/home/u/.koonj/certs', platform: 'darwin' as const };

  it('only asks follow-up questions when they apply', () => {
    const questions = installQuestions(defaults);
    expect(nextQuestion(questions, { host: 'localhost', uiPort: '80', https: false, dataDir: '/d', observability: false })?.id).toBe('smtp');
    expect(nextQuestion(questions, { host: 'localhost', uiPort: '80', https: false, dataDir: '/d', observability: true })?.id).toBe('observabilityEmail');
    expect(nextQuestion(questions, { host: 'localhost', uiPort: '80', https: true })?.id).toBe('certDir');
    expect(questions.some((question) => question.id === 'fuse')).toBe(false);
    expect(installQuestions({ ...defaults, platform: 'linux' }).some((question) => question.id === 'fuse')).toBe(true);
  });

  it('validates answers with the config schema', () => {
    const questions = installQuestions(defaults);
    const validate = (id: string, value: string) => {
      const question = questions.find((q) => q.id === id);
      return question && 'validate' in question ? question.validate?.(value, {}) : undefined;
    };
    expect(validate('host', 'http://x')).toMatch(/hostname/);
    expect(validate('host', 'koonj.lan')).toBeUndefined();
    expect(validate('uiPort', '8180')).toMatch(/already used/);
    expect(validate('uiPort', 'abc')).toMatch(/port number/);
  });

  it('turns HTTPS answers into a TLS config', () => {
    const answers = { host: 'koonj.lan', uiPort: '80', https: true, certDir: '/srv/certs', httpsPort: '8443', httpToo: false, dataDir: '/d' };
    expect(answersToConfig(answers)).toMatchObject({ ports: { ui: 80, uiHttps: 8443 }, tls: { mode: 'redirect', certDir: expandPath('/srv/certs') } });
    expect(answersToConfig({ ...answers, httpToo: true })).toMatchObject({ tls: { mode: 'both' } });
    expect(answersToConfig({ ...answers, https: false })).not.toHaveProperty('tls');
    const port = installQuestions(defaults).find((question) => question.id === 'httpsPort');
    expect(port && 'validate' in port ? port.validate?.('80', answers) : undefined).toMatch(/already used/);
  });

  it('combines the TLS flags with a config file', () => {
    const certDir = expandPath('/srv/certs');
    expect(presetTls(undefined, {})).toBeUndefined();
    expect(presetTls(undefined, { certDir: '/srv/certs' })).toEqual({ mode: 'redirect', certDir });
    expect(presetTls({ mode: 'both', certDir: '/old' }, { certDir: '/srv/certs' })).toEqual({ mode: 'both', certDir });
    expect(presetTls({ mode: 'both', certDir: '/srv/certs' }, { mode: 'http' })).toEqual({ mode: 'http', certDir });
    expect(() => presetTls(undefined, { mode: 'https' })).toThrow(/--tls must be http, both, redirect/);
  });

  it('builds the install config, keeping the SMTP password out of it', () => {
    const answers = {
      host: 'koonj.lan',
      uiPort: '8080',
      dataDir: '~/koonj-data',
      observability: true,
      observabilityEmail: 'ops@example.com',
      smtp: true,
      smtpHost: 'smtp.example.com',
      smtpPort: '465',
      smtpTls: 'SSL',
      smtpFrom: 'koonj@example.com',
      smtpUsername: 'koonj',
      smtpPassword: 'hunter2',
    };
    expect(answersToConfig(answers)).toEqual({
      host: 'koonj.lan',
      ports: { ui: 8080 },
      dataDir: expandPath('~/koonj-data'),
      observability: { enabled: true, rootEmail: 'ops@example.com' },
      smtp: { host: 'smtp.example.com', port: 465, tls: 'SSL', from: 'koonj@example.com', username: 'koonj' },
    });
    expect(smtpPassword(answers)).toBe('hunter2');
  });

  it('expands ~ in paths', () => {
    expect(expandPath('~/data', '/home/u')).toBe(join('/home/u', 'data'));
    expect(expandPath('/abs', '/home/u')).toBe('/abs');
  });
});

// Ink renders take ~1 s each under vitest (they are instant in a real terminal).
describe('Wizard', { timeout: 30_000 }, () => {
  const questions: Question[] = [
    { id: 'name', kind: 'text', label: 'Name', initial: 'koonj', validate: (v) => (v === 'bad' ? 'Not that one' : undefined) },
    { id: 'more', kind: 'confirm', label: 'More?', initial: false },
    { id: 'extra', kind: 'text', label: 'Extra', initial: '', when: (a) => a.more === true },
  ];

  it('asks each question in turn and skips ones that do not apply', async () => {
    const onDone = vi.fn();
    const { stdin, lastFrame } = render(<Wizard questions={questions} onDone={onDone} />);
    await tick();
    expect(lastFrame()).toContain('Name');
    stdin.write(ENTER); // accept the default
    await tick();
    expect(lastFrame()).toMatch(/✔ Name koonj/);
    stdin.write('n');
    await tick();
    expect(onDone).toHaveBeenCalledWith({ name: 'koonj', more: false });
  });

  it('shows a validation error and keeps asking', async () => {
    const onDone = vi.fn();
    const only: Question[] = [{ ...questions[0]!, initial: '' } as Question];
    const { stdin, lastFrame } = render(<Wizard questions={only} onDone={onDone} />);
    await tick();
    stdin.write('bad');
    await tick();
    stdin.write(ENTER);
    await tick();
    expect(lastFrame()).toContain('Not that one');
    expect(onDone).not.toHaveBeenCalled();
  });
});
