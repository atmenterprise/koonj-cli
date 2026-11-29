import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as tar from 'tar';
import { z } from 'zod';
import { KoonjError } from '../errors.js';
import { task, type Emit } from '../tasks.js';
import { loadInstallation, type Deps, type Installation } from './context.js';
import { startStack } from './install.js';

export const BACKUP_FORMAT = 1;

const BackupInfoSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.string(),
  createdAt: z.string(),
  databases: z.array(z.string()).min(1),
});
export type BackupInfo = z.infer<typeof BackupInfoSchema>;

/** Services that use the databases and must be stopped while they are restored. */
const DATABASE_CLIENTS = ['koonj-smb', 'koonj-fuse', 'koonj-ui', 'koonj-notification-worker', 'koonj-transfer-worker', 'koonj-server', 'keycloak'];

function databases(env: Record<string, string>): { name: string; file: string }[] {
  return [
    { name: env.KOONJ_DB_NAME || 'koonj', file: 'koonj.dump' },
    { name: 'keycloak', file: 'keycloak.dump' },
  ];
}

function superuser(env: Record<string, string>): string {
  return env.KOONJ_DB_USERNAME || 'koonj';
}

async function ensurePostgres(install: Installation): Promise<void> {
  await install.compose.up({ services: ['postgres'], waitTimeoutSeconds: 120 });
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
}

/**
 * Writes backups/koonj-backup-<time>.tar.gz holding pg_dump archives of the
 * Koonj and Keycloak databases plus the .env and koonj.json. The archive
 * contains secrets, so it is readable only by its owner.
 */
export async function backup(deps: Deps, emit: Emit, install?: Installation): Promise<{ file: string; info: BackupInfo }> {
  const current = install ?? (await loadInstallation(deps));
  const name = `koonj-backup-${timestamp(deps.now())}`;
  await mkdir(deps.paths.backupsDir, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(tmpdir(), 'koonj-backup-'));
  const staging = join(work, name);
  await mkdir(staging);
  try {
    await task(emit, 'postgres', 'Make sure the database is running', () => ensurePostgres(current));
    const dbs = databases(current.env);
    for (const db of dbs) {
      await task(emit, `dump-${db.name}`, `Back up the ${db.name} database`, () =>
        current.compose.execWithFiles(
          'postgres',
          ['pg_dump', '--username', superuser(current.env), '--format', 'custom', '--dbname', db.name],
          { stdoutFile: join(staging, db.file) },
          `back up the ${db.name} database`,
        ),
      );
    }
    const info: BackupInfo = {
      format: BACKUP_FORMAT,
      version: current.state.version,
      createdAt: deps.now().toISOString(),
      databases: dbs.map((db) => db.file),
    };
    const file = join(deps.paths.backupsDir, `${name}.tar.gz`);
    await task(emit, 'archive', 'Write the backup archive', async () => {
      await cp(deps.paths.envFile, join(staging, 'env'));
      await cp(deps.paths.stateFile, join(staging, 'koonj.json'));
      await writeFile(join(staging, 'backup.json'), `${JSON.stringify(info, null, 2)}\n`);
      await tar.c({ gzip: true, file, cwd: work, portable: true }, [name]);
      await chmod(file, 0o600);
    });
    return { file, info };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function listBackups(deps: Deps): Promise<string[]> {
  try {
    const entries = await readdir(deps.paths.backupsDir);
    return entries.filter((entry) => /^koonj-backup-.*\.tar\.gz$/.test(entry)).sort().reverse().map((entry) => join(deps.paths.backupsDir, entry));
  } catch {
    return [];
  }
}

/** Reads a backup's metadata without restoring anything. */
export async function inspectBackup(file: string): Promise<BackupInfo> {
  const work = await mkdtemp(join(tmpdir(), 'koonj-inspect-'));
  try {
    await tar.x({ file, cwd: work, strict: true, filter: (path) => basename(path) === 'backup.json' });
    const [root] = await readdir(work);
    if (!root) throw new KoonjError(`${file} is not a Koonj backup.`);
    return BackupInfoSchema.parse(JSON.parse(await readFile(join(work, root, 'backup.json'), 'utf8')));
  } catch (error) {
    if (error instanceof KoonjError) throw error;
    throw new KoonjError(`${file} is not a readable Koonj backup.`, undefined, { cause: error });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Restores both databases from a backup into the current install, then
 * restarts the stack. The current .env is kept: database roles and their
 * passwords live in the PostgreSQL volume, not in the dump.
 */
export async function restore(file: string, deps: Deps, emit: Emit): Promise<BackupInfo> {
  const install = await loadInstallation(deps);
  const info = await inspectBackup(file);
  const work = await mkdtemp(join(tmpdir(), 'koonj-restore-'));
  try {
    await tar.x({ file, cwd: work, strict: true });
    const [root] = await readdir(work);
    const dir = join(work, root ?? '');
    const present = new Set(await readdir(dir));
    await task(emit, 'stop', 'Stop the services that use the database', async () => {
      const services = new Set(await install.compose.services());
      await install.compose.stop(DATABASE_CLIENTS.filter((service) => services.has(service)));
    });
    await task(emit, 'postgres', 'Make sure the database is running', () => ensurePostgres(install));
    for (const db of databases(install.env)) {
      if (!present.has(db.file)) continue;
      await task(emit, `restore-${db.name}`, `Restore the ${db.name} database`, () =>
        install.compose.execWithFiles(
          'postgres',
          // --create drops and recreates the database itself (owner and grants included), so objects
          // created after the backup do not survive. pg_restore connects to `postgres` to do that.
          ['pg_restore', '--username', superuser(install.env), '--clean', '--if-exists', '--create', '--exit-on-error', '--dbname', 'postgres'],
          { stdinFile: join(dir, db.file) },
          `restore the ${db.name} database`,
        ),
      );
    }
    await task(emit, 'start', 'Start Koonj', (progress) => startStack(install.compose, progress));
    return info;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

