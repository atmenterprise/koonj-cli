import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * On-disk layout under KOONJ_HOME (default ~/.koonj):
 *
 *   koonj.json            install state and the user's config (no secrets)
 *   releases/<version>/   pristine extracted bundles, kept as the merge base for upgrades
 *   deployment/           the live compose project: bundle files + generated .env
 *   data/                 default host directory mounted into koonj-server
 *   backups/              database and config backups
 */
export interface KoonjPaths {
  home: string;
  stateFile: string;
  releasesDir: string;
  deploymentDir: string;
  envFile: string;
  defaultDataDir: string;
  backupsDir: string;
  release(version: string): string;
}

export function koonjHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env.KOONJ_HOME?.trim();
  return override ? resolve(override) : join(home, '.koonj');
}

export function koonjPaths(home: string = koonjHome()): KoonjPaths {
  const releasesDir = join(home, 'releases');
  const deploymentDir = join(home, 'deployment');
  return {
    home,
    stateFile: join(home, 'koonj.json'),
    releasesDir,
    deploymentDir,
    envFile: join(deploymentDir, '.env'),
    defaultDataDir: join(home, 'data'),
    backupsDir: join(home, 'backups'),
    release(version) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) throw new Error(`Invalid version: ${version}`);
      return join(releasesDir, version);
    },
  };
}
