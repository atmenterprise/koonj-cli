import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { KoonjError } from '../errors.js';
import {
  defaultRunner,
  defaultStreamRunner,
  type LineHandler,
  type RunResult,
  type Runner,
  type StreamRunner,
} from '../exec.js';

export interface ComposeProject {
  /** Directory holding the compose files; relative paths inside them resolve here. */
  directory: string;
  /** Compose project name (`-p`). The bundle's compose file sets `name: koonj`. */
  name: string;
  /** Compose files, relative to `directory` or absolute, in override order. */
  files: readonly string[];
  /** Compose profiles to enable (`fuse`, `smb`). */
  profiles: readonly string[];
  /** Env file used for variable interpolation. Defaults to `<directory>/.env`. */
  envFile?: string;
}

const PsEntrySchema = z
  .object({
    Name: z.string(),
    Service: z.string(),
    State: z.string(),
    Health: z.string().optional().default(''),
    ExitCode: z.number().optional().default(0),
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
    };
  });
}

export interface UpOptions {
  /** Wait for services to be running/healthy (`--wait`). Default true. */
  wait?: boolean;
  waitTimeoutSeconds?: number;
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
  constructor(
    readonly project: ComposeProject,
    private readonly run: Runner = defaultRunner,
    private readonly stream: StreamRunner = defaultStreamRunner,
  ) {
    if (project.files.length === 0) throw new Error('A compose project needs at least one compose file.');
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
    const result = await this.run('docker', this.args(subcommand), { cwd: this.project.directory });
    return this.ensureOk(result, action);
  }

  private async execStreaming(subcommand: readonly string[], action: string, onLine: LineHandler): Promise<RunResult> {
    const result = await this.stream('docker', this.args(subcommand), onLine, { cwd: this.project.directory });
    return this.ensureOk(result, action);
  }

  private ensureOk(result: RunResult, action: string): RunResult {
    if (result.notFound) {
      throw new KoonjError('Docker is not installed or not on PATH.', 'Run `koonj doctor` to check your setup.');
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split('\n').slice(-5).join('\n');
      throw new KoonjError(`docker compose failed to ${action}.${detail ? `\n${detail}` : ''}`);
    }
    return result;
  }

  /** Validates the compose files and env file together without starting anything. */
  async validate(): Promise<void> {
    await this.exec(['config', '--quiet'], 'validate the configuration');
  }

  /** The service names compose sees with the current files and profiles. */
  async services(): Promise<string[]> {
    const result = await this.exec(['config', '--services'], 'list services');
    return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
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
    await this.execStreaming(args, 'start the stack', onLine);
  }

  async stop(onLine: LineHandler = () => {}): Promise<void> {
    await this.execStreaming(['stop'], 'stop the stack', onLine);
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

  async logs(services: readonly string[], options: LogsOptions, onLine: LineHandler): Promise<void> {
    const args = ['logs', '--no-color'];
    if (options.follow) args.push('--follow');
    if (options.tail !== undefined) args.push('--tail', String(options.tail));
    if (options.timestamps) args.push('--timestamps');
    await this.execStreaming([...args, ...services], 'read logs', onLine);
  }
}
