import { createInterface } from 'node:readline';
import { execa, type Options } from 'execa';

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The executable could not be found on PATH. */
  notFound: boolean;
}

export type OutputStream = 'stdout' | 'stderr';
export type LineHandler = (line: string, stream: OutputStream) => void;

/** Runs a command to completion and captures its output. Never throws for a non-zero exit. */
export type Runner = (file: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

/** Like {@link Runner}, but also reports each output line as it arrives. */
export type StreamRunner = (
  file: string,
  args: readonly string[],
  onLine: LineHandler,
  options?: RunOptions,
) => Promise<RunResult>;

function toExecaOptions(options: RunOptions): Options {
  return {
    reject: false,
    stdin: 'ignore',
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    ...(options.env !== undefined && { env: options.env }),
    ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
  };
}

function toRunResult(result: {
  exitCode?: number | undefined;
  stdout?: unknown;
  stderr?: unknown;
  code?: string | undefined;
}): RunResult {
  return {
    exitCode: result.exitCode ?? 1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    notFound: result.code === 'ENOENT',
  };
}

export const defaultRunner: Runner = async (file, args, options = {}) => {
  const result = await execa(file, args, toExecaOptions(options));
  return toRunResult(result as Parameters<typeof toRunResult>[0]);
};

export const defaultStreamRunner: StreamRunner = async (file, args, onLine, options = {}) => {
  const subprocess = execa(file, args, toExecaOptions(options));
  const pipes: Promise<void>[] = [];
  for (const stream of ['stdout', 'stderr'] as const) {
    const source = subprocess[stream];
    if (!source) continue;
    const lines = createInterface({ input: source, crlfDelay: Infinity });
    lines.on('line', (line) => onLine(line, stream));
    pipes.push(new Promise((resolve) => lines.once('close', resolve)));
  }
  const result = await subprocess;
  await Promise.all(pipes);
  return toRunResult(result as Parameters<typeof toRunResult>[0]);
};

export interface RedirectOptions extends RunOptions {
  /** Feed this file to the command's stdin. */
  stdinFile?: string;
  /** Write the command's stdout to this file (binary-safe). */
  stdoutFile?: string;
}

/** Runs a command with stdin and/or stdout connected to files, e.g. `pg_dump > file`. */
export type RedirectRunner = (file: string, args: readonly string[], options: RedirectOptions) => Promise<RunResult>;

export const defaultRedirectRunner: RedirectRunner = async (file, args, options) => {
  const result = await execa(file, args, {
    ...toExecaOptions(options),
    stdin: options.stdinFile !== undefined ? { file: options.stdinFile } : 'ignore',
    ...(options.stdoutFile !== undefined && { stdout: { file: options.stdoutFile } }),
  });
  return toRunResult(result as Parameters<typeof toRunResult>[0]);
};

/** Runs a command attached to this terminal (logs -f, $EDITOR). Resolves with its exit code. */
export type InteractiveRunner = (file: string, args: readonly string[], options?: RunOptions) => Promise<number>;

export const defaultInteractiveRunner: InteractiveRunner = async (file, args, options = {}) => {
  const { stdin: _stdin, ...base } = toExecaOptions(options);
  const result = await execa(file, args, { ...base, stdio: 'inherit' });
  if ((result as { code?: string }).code === 'ENOENT') return 127;
  return result.exitCode ?? 1;
};

/** Every way the CLI runs external commands, injectable as one unit for tests. */
export interface Runners {
  run: Runner;
  stream: StreamRunner;
  redirect: RedirectRunner;
  interactive: InteractiveRunner;
}

export const defaultRunners: Runners = {
  run: defaultRunner,
  stream: defaultStreamRunner,
  redirect: defaultRedirectRunner,
  interactive: defaultInteractiveRunner,
};

export function withDefaultRunners(partial: Partial<Runners> = {}): Runners {
  return { ...defaultRunners, ...partial };
}
