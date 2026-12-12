import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { KoonjConfigSchema, SMTP_TLS_MODES, TLS_MODES } from '../core/config/schema.js';
import { KoonjError } from '../core/errors.js';
import type { InstallConfigInput } from '../core/ops/install.js';
import type { Answers, Question } from '../ui/wizard.js';

export interface WizardDefaults {
  uiPort: number;
  dataDir: string;
  certDir: string;
  platform: NodeJS.Platform;
}

/** Expands a leading ~ and makes the path absolute. */
export function expandPath(path: string, home: string = homedir()): string {
  const expanded = path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

type TlsInput = NonNullable<InstallConfigInput['tls']>;

/** The `tls` section from a --config file with the install flags on top. A certificate folder alone means HTTPS only. */
export function presetTls(file: TlsInput | undefined, flags: { mode?: string; certDir?: string }): TlsInput | undefined {
  const mode = TLS_MODES.find((known) => known === flags.mode);
  if (flags.mode !== undefined && mode === undefined) throw new KoonjError(`--tls must be ${TLS_MODES.join(', ')}; got '${flags.mode}'.`);
  if (!file && flags.mode === undefined && flags.certDir === undefined) return undefined;
  const certDir = flags.certDir ?? file?.certDir;
  return {
    ...file,
    ...(mode !== undefined ? { mode } : flags.certDir !== undefined && { mode: file?.mode ?? 'redirect' }),
    ...(certDir !== undefined && { certDir: expandPath(certDir) }),
    ...(file?.caBundle !== undefined && { caBundle: expandPath(file.caBundle) }),
    ...(file?.internalDir !== undefined && { internalDir: expandPath(file.internalDir) }),
  };
}

const str = (answers: Answers, id: string): string => (typeof answers[id] === 'string' ? (answers[id] as string) : '');
const bool = (answers: Answers, id: string): boolean => answers[id] === true;

export function answersToConfig(answers: Answers): InstallConfigInput {
  const config: InstallConfigInput = {
    host: str(answers, 'host') || 'localhost',
    ports: { ui: Number(str(answers, 'uiPort') || 80) },
    dataDir: expandPath(str(answers, 'dataDir')),
    observability: bool(answers, 'observability')
      ? { enabled: true, rootEmail: str(answers, 'observabilityEmail') }
      : { enabled: false },
  };
  if (bool(answers, 'https')) {
    config.tls = { mode: bool(answers, 'httpToo') ? 'both' : 'redirect', certDir: expandPath(str(answers, 'certDir')) };
    config.ports = { ...config.ports, uiHttps: Number(str(answers, 'httpsPort') || 443) };
  }
  if (bool(answers, 'smtp')) {
    config.smtp = {
      host: str(answers, 'smtpHost'),
      port: Number(str(answers, 'smtpPort') || 587),
      tls: (str(answers, 'smtpTls') || 'STARTTLS') as (typeof SMTP_TLS_MODES)[number],
      ...(str(answers, 'smtpFrom') && { from: str(answers, 'smtpFrom') }),
      ...(str(answers, 'smtpUsername') && { username: str(answers, 'smtpUsername') }),
    };
  }
  if (bool(answers, 'fuse')) config.fuse = { enabled: true, smb: bool(answers, 'smb') };
  return config;
}

/** The SMTP password is a secret, so it is passed separately from the config. */
export function smtpPassword(answers: Answers): string | undefined {
  return bool(answers, 'smtp') && str(answers, 'smtpPassword') ? str(answers, 'smtpPassword') : undefined;
}

/** Validates one answer by checking the config it would produce, reporting only that field's problem. */
function fieldError(path: string, build: (value: string) => Answers) {
  return (value: string, answers: Answers): string | undefined => {
    const candidate = { ...answersToConfig({ ...answers, ...build(value) }), version: '0.0.0' };
    const result = KoonjConfigSchema.safeParse(candidate);
    return result.error?.issues.find((issue) => issue.path.join('.') === path)?.message;
  };
}

const portValidator = (path: string, id: string) => (value: string, answers: Answers) => {
  if (!/^\d+$/.test(value)) return 'Enter a port number';
  return fieldError(path, (v) => ({ [id]: v }))(value, answers);
};

export function installQuestions(defaults: WizardDefaults): Question[] {
  const httpsOn = (answers: Answers) => bool(answers, 'https');
  const smtpOn = (answers: Answers) => bool(answers, 'smtp');
  const questions: Question[] = [
    {
      id: 'host',
      kind: 'text',
      label: 'Hostname or IP address people will use to reach Koonj',
      initial: 'localhost',
      hint: 'Use localhost for this computer only, or a LAN name/IP to share it.',
      validate: fieldError('host', (v) => ({ host: v })),
    },
    {
      id: 'uiPort',
      kind: 'text',
      label: 'Port for the Koonj console',
      initial: String(defaults.uiPort),
      ...(defaults.uiPort !== 80 && { hint: 'Port 80 is in use, so another port is suggested.' }),
      validate: portValidator('ports.ui', 'uiPort'),
    },
    {
      id: 'https',
      kind: 'confirm',
      label: 'Serve Koonj over HTTPS?',
      initial: false,
      hint: 'You need a certificate for this hostname. You can turn it on later.',
    },
    {
      id: 'certDir',
      kind: 'text',
      label: 'Folder with the certificate (tls.crt) and key (tls.key)',
      initial: defaults.certDir,
      when: httpsOn,
      validate: (value) => (value ? undefined : 'Enter the certificate folder'),
    },
    { id: 'httpsPort', kind: 'text', label: 'HTTPS port for the Koonj console', initial: '443', when: httpsOn, validate: portValidator('ports.uiHttps', 'httpsPort') },
    {
      id: 'httpToo',
      kind: 'confirm',
      label: 'Keep serving plain HTTP as well?',
      initial: false,
      when: httpsOn,
      hint: 'No redirects HTTP to HTTPS. Yes is for API clients that need HTTP.',
    },
    {
      id: 'dataDir',
      kind: 'text',
      label: 'Folder Koonj can catalog files from',
      initial: defaults.dataDir,
      validate: fieldError('dataDir', (v) => ({ dataDir: v })),
    },
    { id: 'observability', kind: 'confirm', label: 'Include OpenObserve for logs, metrics and dashboards?', initial: false },
    {
      id: 'observabilityEmail',
      kind: 'text',
      label: 'OpenObserve admin email',
      initial: '',
      when: (answers) => bool(answers, 'observability'),
      validate: fieldError('observability.rootEmail', (v) => ({ observabilityEmail: v })),
    },
    { id: 'smtp', kind: 'confirm', label: 'Set up email notifications (SMTP) now?', initial: false },
    { id: 'smtpHost', kind: 'text', label: 'SMTP server', initial: '', when: smtpOn, validate: (v) => (v ? undefined : 'Enter the SMTP server') },
    { id: 'smtpPort', kind: 'text', label: 'SMTP port', initial: '587', when: smtpOn, validate: (v) => (/^\d+$/.test(v) ? undefined : 'Enter a port number') },
    {
      id: 'smtpTls',
      kind: 'select',
      label: 'SMTP encryption',
      initial: 'STARTTLS',
      when: smtpOn,
      options: SMTP_TLS_MODES.map((mode) => ({ label: mode, value: mode })),
    },
    {
      id: 'smtpFrom',
      kind: 'text',
      label: 'Sender address',
      initial: '',
      when: smtpOn,
      validate: fieldError('smtp.from', (v) => ({ smtpFrom: v })),
    },
    { id: 'smtpUsername', kind: 'text', label: 'SMTP username (blank for none)', initial: '', when: smtpOn },
    { id: 'smtpPassword', kind: 'password', label: 'SMTP password (blank for none)', when: (a) => smtpOn(a) && str(a, 'smtpUsername') !== '' },
  ];
  if (defaults.platform === 'linux') {
    questions.push(
      { id: 'fuse', kind: 'confirm', label: 'Enable the FUSE gateway (mount the catalog as a folder)?', initial: false },
      { id: 'smb', kind: 'confirm', label: 'Also share it over SMB?', initial: false, when: (answers) => bool(answers, 'fuse') },
    );
  }
  return questions;
}
