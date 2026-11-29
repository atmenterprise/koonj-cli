/**
 * Commands that hand the terminal to another program or print machine
 * output, so they bypass Ink.
 */
import { uiUrl } from './core/config/derive.js';
import { KoonjError } from './core/errors.js';
import { getConfig } from './core/ops/configure.js';
import { loadInstallation, type Deps } from './core/ops/context.js';
import { status } from './core/ops/lifecycle.js';
import { openUrl } from './core/system/system.js';

export async function logsCommand(deps: Deps, services: string[], options: { follow: boolean; tail?: number }): Promise<number> {
  const install = await loadInstallation(deps);
  return install.compose.logs(services, {
    follow: options.follow,
    ...(options.tail !== undefined && { tail: options.tail }),
  });
}

export async function openCommand(deps: Deps): Promise<number> {
  const install = await loadInstallation(deps);
  const url = uiUrl(install.config);
  if (!(await openUrl(url, deps.platform, deps.runners.interactive))) {
    process.stdout.write(`Open ${url} in your browser.\n`);
  }
  return 0;
}

export async function configEditCommand(deps: Deps): Promise<number> {
  const install = await loadInstallation(deps);
  const editor = deps.env.VISUAL || deps.env.EDITOR || (deps.platform === 'win32' ? 'notepad' : 'vi');
  const [file, ...args] = editor.split(/\s+/);
  const code = await deps.runners.interactive(file ?? 'vi', [...args, deps.paths.envFile]);
  if (code !== 0) return code;
  await install.compose.validate();
  process.stdout.write('Saved. Run `koonj restart` to apply the changes.\n');
  return 0;
}

export async function statusJsonCommand(deps: Deps): Promise<number> {
  const result = await status(deps);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.overall === 'running' ? 0 : 3;
}

export async function configJsonCommand(deps: Deps, key: string | undefined, reveal: boolean): Promise<number> {
  const entries = await getConfig(deps, key, reveal);
  process.stdout.write(`${JSON.stringify(Object.fromEntries(entries.map((entry) => [entry.key, entry.value])), null, 2)}\n`);
  return 0;
}

export function printError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  if (error instanceof KoonjError && error.hint) process.stderr.write(`${error.hint}\n`);
}
