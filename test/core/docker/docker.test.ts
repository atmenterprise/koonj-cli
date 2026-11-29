import { describe, expect, it, vi } from 'vitest';
import { Compose, parsePs } from '../../../src/core/docker/compose.js';
import { checkDocker, detectDocker, type DockerInfo } from '../../../src/core/docker/detect.js';
import { KoonjError } from '../../../src/core/errors.js';
import type { RunResult, Runner, StreamRunner } from '../../../src/core/exec.js';

const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', notFound: false });
const requirements = { docker: { minimumVersion: '24.0.0' }, compose: { minimumVersion: '2.17.0' } };

function fakeRunner(responses: Record<string, RunResult>): Runner {
  return async (_file, args) => {
    const key = args.slice(0, 2).join(' ');
    const response = responses[key];
    if (!response) throw new Error(`unexpected command: ${args.join(' ')}`);
    return response;
  };
}

describe('detectDocker', () => {
  it('reports a missing docker CLI', async () => {
    const info = await detectDocker(async () => ({ exitCode: 1, stdout: '', stderr: '', notFound: true }));
    expect(info).toEqual({ clientVersion: null, serverVersion: null, composeVersion: null, daemonError: null });
    expect(checkDocker(info, requirements)).toEqual([expect.objectContaining({ id: 'docker-cli', ok: false })]);
  });

  it('reports a stopped daemon from the client-only version output', async () => {
    const info = await detectDocker(
      fakeRunner({
        'version --format': {
          exitCode: 1,
          stdout: JSON.stringify({ Client: { Version: '27.1.0' }, Server: null }),
          stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.\n',
          notFound: false,
        },
        'compose version': ok('v2.29.1\n'),
      }),
    );
    expect(info).toMatchObject({ clientVersion: '27.1.0', serverVersion: null, composeVersion: 'v2.29.1' });
    expect(info.daemonError).toMatch(/Cannot connect/);
    const failed = checkDocker(info, requirements).filter((check) => !check.ok);
    expect(failed.map((check) => check.id)).toEqual(['docker-daemon']);
  });

  it('flags versions below the manifest minimums', () => {
    const info: DockerInfo = { clientVersion: '20.10.0', serverVersion: '20.10.0', composeVersion: 'v2.12.2', daemonError: null };
    const failed = checkDocker(info, requirements).filter((check) => !check.ok);
    expect(failed.map((check) => check.id)).toEqual(['docker-version', 'compose-version']);
  });
});

describe('parsePs', () => {
  const entry = { Name: 'koonj-postgres-1', Service: 'postgres', State: 'running', Health: 'healthy', ExitCode: 0, Status: 'Up 2 minutes (healthy)', Extra: 'x' };
  const expected = [{ container: 'koonj-postgres-1', service: 'postgres', state: 'running', health: 'healthy', exitCode: 0, status: 'Up 2 minutes (healthy)' }];

  it('parses NDJSON output', () => {
    expect(parsePs(`${JSON.stringify(entry)}\n`)).toEqual(expected);
  });

  it('parses array output from older Compose releases', () => {
    expect(parsePs(JSON.stringify([entry]))).toEqual(expected);
  });

  it('handles no containers', () => {
    expect(parsePs('')).toEqual([]);
  });
});

describe('Compose', () => {
  const project = {
    directory: '/home/u/.koonj/deployment',
    name: 'koonj',
    files: ['docker-compose.yml', 'docker-compose.otel.yml'],
    profiles: ['fuse'],
  };

  it('passes the same project, env file, files and profiles to every command', () => {
    expect(new Compose(project).args(['ps'])).toEqual([
      'compose',
      '--project-directory', '/home/u/.koonj/deployment',
      '--project-name', 'koonj',
      '--env-file', '/home/u/.koonj/deployment/.env',
      '--file', '/home/u/.koonj/deployment/docker-compose.yml',
      '--file', '/home/u/.koonj/deployment/docker-compose.otel.yml',
      '--profile', 'fuse',
      'ps',
    ]);
  });

  it('runs up detached and waits for health', async () => {
    const stream = vi.fn<StreamRunner>(async () => ok());
    await new Compose(project, { run: fakeRunner({}), stream }).up({ waitTimeoutSeconds: 300 });
    expect(stream.mock.calls[0]?.[1].slice(-6)).toEqual(['up', '--detach', '--remove-orphans', '--wait', '--wait-timeout', '300']);
  });

  it('keeps volumes on down unless asked', async () => {
    const stream = vi.fn<StreamRunner>(async () => ok());
    const compose = new Compose(project, { run: fakeRunner({}), stream });
    await compose.down();
    await compose.down({ removeVolumes: true });
    expect(stream.mock.calls[0]?.[1]).not.toContain('--volumes');
    expect(stream.mock.calls[1]?.[1]).toContain('--volumes');
  });

  it('turns a failed command into a KoonjError with the tail of stderr', async () => {
    const failing: Runner = async () => ({ exitCode: 1, stdout: '', stderr: 'line1\nrequired variable KOONJ_DB_PASSWORD is missing', notFound: false });
    const error = await new Compose(project, { run: failing }).validate().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KoonjError);
    expect((error as Error).message).toMatch(/validate the configuration[\s\S]*KOONJ_DB_PASSWORD/);
  });
});
