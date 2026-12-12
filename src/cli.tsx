import { readFile } from 'node:fs/promises';
import { render } from 'ink';
import isInCi from 'is-in-ci';
import meow from 'meow';
import type { ReactElement } from 'react';
import { Overview } from './app.js';
import { CLI_VERSION, SUPPORTED_BUNDLES } from './build-info.js';
import { COMMANDS, findCommand } from './commands.js';
import { DoctorCommand } from './commands/doctor.js';
import { expandPath, presetTls } from './commands/install-questions.js';
import { InstallCommand } from './commands/install.js';
import {
  BackupCommand,
  ConfigGetCommand,
  ConfigSetCommand,
  LifecycleCommand,
  RestoreCommand,
  StatusCommand,
  UninstallCommand,
  UpgradeCommand,
} from './commands/stack.js';
import { KoonjError } from './core/errors.js';
import { defaultDeps, type Deps } from './core/ops/context.js';
import type { InstallConfigInput } from './core/ops/install.js';
import { suggestPort } from './core/system/system.js';
import { UiProvider, type UiEnvironment } from './ui/components.js';
import {
  configEditCommand,
  configJsonCommand,
  doctorJsonCommand,
  logsCommand,
  mountCommand,
  openCommand,
  printError,
  statusJsonCommand,
} from './plain.js';

const width = Math.max(...COMMANDS.map((command) => command.usage.length)) + 3;

const cli = meow(
  `
  Usage
    $ koonj <command> [options]

  Commands
${COMMANDS.map((command) => `    ${command.usage.padEnd(width)}${command.summary}`).join('\n')}

  Install options
    --yes, -y              Don't ask questions; use flags and defaults
    --config <file>        Read install settings from a JSON file
    --host <name>          Hostname or IP browsers use (default localhost)
    --ui-port <port>       Console port (default 80, or a free alternative)
    --tls <mode>           Serve HTTPS: redirect (HTTPS only) or both (HTTP and HTTPS); default http
    --tls-cert-dir <path>  Folder with the certificate (tls.crt) and key (tls.key); implies --tls redirect
    --https-port <port>    Console HTTPS port (default 443)
    --data-dir <path>      Folder Koonj catalogs files from (default ~/.koonj/data)
    --openobserve <email>  Include OpenObserve, with this admin email
    --release <version>    Koonj release to install or upgrade to (default latest)
    --manifest <url|path>  Use this release manifest instead of looking one up

  Other options
    --json                 Machine-readable output (doctor, status, config get)
    --reveal               Show secrets (config get)
    --no-apply             Save a config change without restarting services
    --follow, -f           Keep streaming logs
    --tail <n>             Number of log lines to show
    --no-backup            Skip the backup before an upgrade
    --force                Re-apply the current release (upgrade)
    --allow-downgrade      Allow upgrading to an older release
    --purge                Also delete data and settings (uninstall)
    --mount-point <path>   Where to mount the catalog (mount; default ~/Koonj, or K:\\ on Windows)
    --no-color             Plain text without colours (NO_COLOR=1 works too)

  Examples
    $ koonj install
    $ koonj install --yes --host koonj.lan --ui-port 8080
    $ koonj install --yes --host koonj.example.com --tls-cert-dir /srv/koonj/certs
    $ koonj config set ports.ui 8080
    $ koonj logs -f koonj-server

  Environment
    KOONJ_HOME             Where Koonj is installed (default ~/.koonj)
    KOONJ_RELEASES_URL     Where releases come from: an https base or oci://<registry>/<repo>
                           (default oci://docker.io/appsthatmatter/koonj-cli)
    KOONJ_PROJECT_NAME     Docker Compose project name (default koonj)
    KOONJ_DEBUG            Show stack traces for unexpected errors
    CI                     When set, never prompt and print plain progress lines

  Exit codes
    0 success · 1 failure · 2 unknown command · 3 Koonj is not fully running (status)
`,
  {
    importMeta: import.meta,
    // Compiled in: standalone binaries have no package.json for meow to read.
    version: CLI_VERSION,
    description: false,
    flags: {
      yes: { type: 'boolean', shortFlag: 'y', default: false },
      config: { type: 'string' },
      host: { type: 'string' },
      uiPort: { type: 'number' },
      dataDir: { type: 'string' },
      tls: { type: 'string' },
      tlsCertDir: { type: 'string' },
      httpsPort: { type: 'number' },
      openobserve: { type: 'string' },
      release: { type: 'string' },
      manifest: { type: 'string' },
      json: { type: 'boolean', default: false },
      reveal: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: true },
      follow: { type: 'boolean', shortFlag: 'f', default: false },
      tail: { type: 'number' },
      backup: { type: 'boolean', default: true },
      force: { type: 'boolean', default: false },
      allowDowngrade: { type: 'boolean', default: false },
      purge: { type: 'boolean', default: false },
      mountPoint: { type: 'string' },
    },
  },
);

type Flags = typeof cli.flags;

/**
 * One decision for the whole run. In CI or with piped output there are no
 * prompts and progress is printed as plain lines instead of redrawn.
 */
const ui: UiEnvironment = {
  liveOutput: Boolean(process.stdout.isTTY) && !isInCi,
  canPrompt: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !isInCi,
};

function requireInteractive(what: string): void {
  if (!ui.canPrompt) throw new KoonjError(`${what} asks for confirmation, but this is not an interactive terminal.`, 'Pass --yes to confirm in advance.');
}

/** Builds a non-interactive install config from --config and flags (flags win). */
async function presetConfig(flags: Flags, deps: Deps): Promise<{ config: InstallConfigInput; smtpPassword?: string }> {
  let file: Partial<InstallConfigInput> & { smtpPassword?: string } = {};
  if (flags.config) {
    try {
      file = JSON.parse(await readFile(expandPath(flags.config), 'utf8')) as typeof file;
    } catch (error) {
      throw new KoonjError(`Could not read ${flags.config} as JSON.`, undefined, { cause: error });
    }
  }
  const { smtpPassword, ...fromFile } = file;
  const uiPort = flags.uiPort ?? fromFile.ports?.ui ?? (await suggestPort(80, [8080, 8000, 8888, 18080]));
  const tls = presetTls(fromFile.tls, {
    ...(flags.tls !== undefined && { mode: flags.tls }),
    ...(flags.tlsCertDir !== undefined && { certDir: flags.tlsCertDir }),
  });
  const config: InstallConfigInput = {
    ...fromFile,
    host: flags.host ?? fromFile.host ?? 'localhost',
    ports: { ...fromFile.ports, ui: uiPort, ...(flags.httpsPort !== undefined && { uiHttps: flags.httpsPort }) },
    ...(tls !== undefined && { tls }),
    dataDir: expandPath(flags.dataDir ?? fromFile.dataDir ?? deps.paths.defaultDataDir),
    ...(flags.openobserve !== undefined && { observability: { enabled: true, rootEmail: flags.openobserve } }),
  };
  return smtpPassword === undefined ? { config } : { config, smtpPassword };
}

async function inkElement(command: string, args: string[], flags: Flags, deps: Deps): Promise<ReactElement | number> {
  const release = flags.release === undefined ? {} : { release: flags.release };
  const manifest = flags.manifest === undefined ? {} : { manifest: flags.manifest };
  switch (command) {
    case 'doctor':
      return flags.json ? doctorJsonCommand(deps) : <DoctorCommand deps={deps} />;
    case 'install': {
      if (flags.yes || flags.config || !ui.canPrompt) {
        const preset = await presetConfig(flags, deps);
        return <InstallCommand deps={deps} preset={preset.config} {...(preset.smtpPassword !== undefined && { smtpPassword: preset.smtpPassword })} {...release} {...manifest} />;
      }
      return <InstallCommand deps={deps} {...release} {...manifest} />;
    }
    case 'start':
    case 'stop':
    case 'restart':
      return <LifecycleCommand deps={deps} action={command} />;
    case 'status':
      return flags.json ? statusJsonCommand(deps) : <StatusCommand deps={deps} />;
    case 'logs':
      return logsCommand(deps, args, { follow: flags.follow, ...(flags.tail !== undefined && { tail: flags.tail }) });
    case 'open':
      return openCommand(deps);
    case 'mount':
      return mountCommand(deps, flags.mountPoint === undefined ? undefined : expandPath(flags.mountPoint));
    case 'config': {
      const [sub = 'get', key, ...rest] = args;
      if (sub === 'get') {
        return flags.json ? configJsonCommand(deps, key, flags.reveal) : <ConfigGetCommand deps={deps} {...(key !== undefined && { keyName: key })} reveal={flags.reveal} />;
      }
      if (sub === 'set') {
        if (key === undefined || rest.length === 0) throw new KoonjError('Usage: koonj config set <setting> <value>', 'Use "" for an empty value.');
        return <ConfigSetCommand deps={deps} keyName={key} value={rest.join(' ')} apply={flags.apply} />;
      }
      if (sub === 'edit') return configEditCommand(deps);
      throw new KoonjError(`Unknown config command: ${sub}`, 'Use koonj config get, set or edit.');
    }
    case 'upgrade':
      if (!flags.yes) requireInteractive('Upgrading');
      return (
        <UpgradeCommand
          deps={deps}
          yes={flags.yes}
          options={{ ...release, ...manifest, skipBackup: !flags.backup, force: flags.force, allowDowngrade: flags.allowDowngrade }}
        />
      );
    case 'backup':
      return <BackupCommand deps={deps} />;
    case 'restore':
      if (!flags.yes) requireInteractive('Restoring');
      return <RestoreCommand deps={deps} yes={flags.yes} {...(args[0] !== undefined && { file: expandPath(args[0]) })} />;
    case 'uninstall':
      if (!flags.yes) requireInteractive('Uninstalling');
      return <UninstallCommand deps={deps} purge={flags.purge} yes={flags.yes} />;
    default:
      throw new Error(`unhandled command ${command}`);
  }
}

async function main(): Promise<void> {
  const [command, ...args] = cli.input;
  const deps = defaultDeps();

  let element: ReactElement | number;
  if (command === undefined || !findCommand(command)) {
    element = <Overview version={CLI_VERSION} supports={SUPPORTED_BUNDLES} {...(command !== undefined && { unknown: command })} />;
  } else {
    element = await inkElement(command, args, cli.flags, deps);
  }

  if (typeof element === 'number') {
    process.exitCode = element;
    return;
  }
  const app = render(<UiProvider value={ui}>{element}</UiProvider>, { interactive: ui.liveOutput });
  await app.waitUntilExit();
}

export function run(): Promise<void> {
  return main().catch((error: unknown) => {
    printError(error);
    process.exitCode = 1;
  });
}
