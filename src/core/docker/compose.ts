import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { diagnose, type DiagnoseContext } from '../diagnose.js';
import { KoonjError } from '../errors.js';
import { withDefaultRunners, type LineHandler, type RunResult, type Runners } from '../exec.js';

export interface ComposeProject {
  /** Directory holding the compose files; relative paths inside them resolve here. */
  directory: string;
  /** Compose project name (`-p`). */
  name: string;
  /** Compose files, relative to `directory` or absolute, in override order. */
  files: readonly string[];
  /** Compose profiles to enable (`fuse`, `smb`). */
  profiles: readonly string[];
  /** Env file used for variable interpolation. Defaults to `<directory>/.env`. */
  envFile?: string;
  /** Lets failures name the setting behind a busy port. */
  diagnoseContext?: DiagnoseContext;
}

/** A failed compose command. `output` keeps Docker's own text for further diagnosis. */
export class ComposeError extends KoonjError {
  override readonly name = 'ComposeError';
  constructor(
    message: string,
    hint: string | undefined,
    readonly output: string,
    details: readonly string[] = [],
  ) {
    super(message, hint, { details });
  }
}

const PsEntrySchema = z
  .object({
    Name: z.string(),
    Service: z.string(),
    State: z.string(),
    Health: z.string().optional().default(''),
    ExitCode: z.number().optional().default(0),
    Status: z.string().optional().default(''),
  })
  .loose();

export interface ServiceStatus {
  container: string;
  service: string;
  /** created | running | restarting | paused | exited | dead */
  state: string;
  /** healthy | unhealthy | starting, or '' when the service has no healthcheck. */
  health: string;
  exitCode: number;
  /** Human-readable status, e.g. "Up 5 minutes (healthy)". */
  status: string;
}

/** Parses `docker compose ps --format json`, which is NDJSON on current Compose and a JSON array on older releases. */
export function parsePs(stdout: string): ServiceStatus[] {
  const text = stdout.trim();
  if (text === '') return [];
  const raw: unknown[] = text.startsWith('[')
    ? (JSON.parse(text) as unknown[])
    : text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as unknown);
  return raw.map((entry) => {
    const parsed = PsEntrySchema.parse(entry);
    return {
      container: parsed.Name,
      service: parsed.Service,
      state: parsed.State,
      health: parsed.Health,
      exitCode: parsed.ExitCode,
      status: parsed.Status,
    };
  });
}

export interface ProgressLine {
  kind: 'image' | 'container' | 'network' | 'volume' | 'service';
  name: string;
  status: string;
}

/**
 * Parses Compose's plain (non-TTY) progress lines, e.g. ` Image postgres:18 Pulled`
 * or ` Container koonj-postgres-1 Healthy`. Older releases omit the resource kind.
 */
export function parseProgressLine(line: string): ProgressLine | null {
  const match = line.trim().match(/^(?:(Image|Container|Network|Volume)\s+)?(\S+)\s+([A-Z][a-z]+)$/);
  if (!match) return null;
  const [, kind, name = '', status = ''] = match;
  return { kind: (kind?.toLowerCase() ?? 'service') as ProgressLine['kind'], name, status };
}

export interface UpOptions {
  /** Wait for services to be running/healthy (`--wait`). Default true. */
  wait?: boolean;
  waitTimeoutSeconds?: number;
  /** Only these services (and their dependencies). */
  services?: readonly string[];
}

export interface LogsOptions {
  follow?: boolean;
  tail?: number;
  timestamps?: boolean;
}

/**
 * Thin wrapper over `docker compose` that always passes the same project
 * directory, files, profiles and env file, so every command addresses the
 * same stack. The CLI never talks to the Docker API directly: a user can
 * always fall back to plain `docker compose` in the deployment directory.
 */
export class Compose {
  private readonly runners: Runners;

  constructor(
    readonly project: ComposeProject,
    runners: Partial<Runners> = {},
  ) {
    if (project.files.length === 0) throw new Error('A compose project needs at least one compose file.');
    this.runners = withDefaultRunners(runners);
  }

  /** The same project with different profiles, e.g. the core stack without the FUSE gateway. */
  withProfiles(profiles: readonly string[]): Compose {
    return new Compose({ ...this.project, profiles }, this.runners);
  }

  /** Global arguments placed before every compose subcommand. */
  globalArgs(): string[] {
    const { directory, name, files, profiles } = this.project;
    const envFile = this.project.envFile ?? join(directory, '.env');
    return [
      'compose',
      '--project-directory',
      directory,
      '--project-name',
      name,
      '--env-file',
      envFile,
      ...files.flatMap((file) => ['--file', isAbsolute(file) ? file : join(directory, file)]),
      ...profiles.flatMap((profile) => ['--profile', profile]),
    ];
  }

  args(subcommand: readonly string[]): string[] {
    return [...this.globalArgs(), ...subcommand];
  }

  private async exec(subcommand: readonly string[], action: string): Promise<RunResult> {
    const result = await this.runners.run('docker', this.args(subcommand), { cwd: this.project.directory });
    return ensureOk(result, action, this.project.diagnoseContext);
  }

  private async execStreaming(subcommand: readonly string[], action: string, onLine: LineHandler): Promise<RunResult> {
    const result = await this.runners.stream('docker', this.args(subcommand), onLine, { cwd: this.project.directory });
    return ensureOk(result, action, this.project.diagnoseContext);
  }

  /** Validates the compose files and env file together without starting anything. */
  async validate(): Promise<void> {
    await this.exec(['config', '--quiet'], 'validate the configuration');
  }

  /** The service names compose sees with the current files and profiles. */
  async services(): Promise<string[]> {
    const result = await this.exec(['config', '--services'], 'list services');
    return lines(result.stdout);
  }

  /** Every image the stack uses. */
  async images(): Promise<string[]> {
    const result = await this.exec(['config', '--images'], 'list images');
    return [...new Set(lines(result.stdout))];
  }

  async pull(onLine: LineHandler = () => {}): Promise<void> {
    await this.execStreaming(['pull', '--ignore-buildable'], 'pull images', onLine);
  }

  async up(options: UpOptions = {}, onLine: LineHandler = () => {}): Promise<void> {
    const args = ['up', '--detach', '--remove-orphans'];
    if (options.wait ?? true) {
      args.push('--wait');
      if (options.waitTimeoutSeconds !== undefined) args.push('--wait-timeout', String(options.waitTimeoutSeconds));
    }
    await this.execStreaming([...args, ...(options.services ?? [])], 'start the stack', onLine);
  }

  async stop(services: readonly string[] = [], onLine: LineHandler = () => {}): Promise<void> {
    await this.execStreaming(['stop', ...services], 'stop the stack', onLine);
  }

  /** Removes containers and networks. Volumes (the database and broker data) are kept unless asked. */
  async down(options: { removeVolumes?: boolean } = {}, onLine: LineHandler = () => {}): Promise<void> {
    const args = ['down', '--remove-orphans'];
    if (options.removeVolumes) args.push('--volumes');
    await this.execStreaming(args, 'remove the stack', onLine);
  }

  async ps(): Promise<ServiceStatus[]> {
    const result = await this.exec(['ps', '--all', '--format', 'json'], 'read service status');
    return parsePs(result.stdout);
  }

  /** Runs a command in a running service, with stdin/stdout connected to files (binary-safe). */
  async execWithFiles(
    service: string,
    command: readonly string[],
    files: { stdinFile?: string; stdoutFile?: string },
    action: string,
  ): Promise<void> {
    const result = await this.runners.redirect('docker', this.args(['exec', '-T', service, ...command]), {
      cwd: this.project.directory,
      ...files,
    });
    ensureOk(result, action, this.project.diagnoseContext);
  }

  /** The last `lines` log lines of a service, captured (for error reports). Never throws. */
  async tail(service: string, lines = 20): Promise<string[]> {
    const result = await this.runners.run('docker', this.args(['logs', '--no-color', '--no-log-prefix', '--tail', String(lines), service]), {
      cwd: this.project.directory,
      timeoutMs: 15_000,
    });
    return `${result.stdout}\n${result.stderr}`.split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(-lines);
  }

  /** Streams logs straight to this terminal. Resolves with the exit code. */
  async logs(services: readonly string[], options: LogsOptions): Promise<number> {
    const args = ['logs'];
    if (options.follow) args.push('--follow');
    if (options.tail !== undefined) args.push('--tail', String(options.tail));
    if (options.timestamps) args.push('--timestamps');
    return this.runners.interactive('docker', this.args([...args, ...services]), { cwd: this.project.directory });
  }
}

function lines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

function ensureOk(result: RunResult, action: string, context: DiagnoseContext = {}): RunResult {
  if (result.notFound) {
    throw new KoonjError('Docker is not installed or not on PATH.', 'Install Docker Desktop or Docker Engine, then run `koonj doctor`.');
  }
  if (result.exitCode !== 0) {
    const output = `${result.stderr}\n${result.stdout}`.trim();
    const known = diagnose(output, context);
    if (known) throw new ComposeError(known.message, known.hint, output);
    // Unrecognised: show Docker's own last lines, de-duplicated (pull errors repeat per image).
    const lines = [...new Set(result.stderr.trim().split('\n').map((line) => line.trim()).filter(Boolean))].slice(-6);
    throw new ComposeError(`docker compose failed to ${action}.`, undefined, output, lines);
  }
  return result;
}
