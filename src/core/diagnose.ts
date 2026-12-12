/**
 * Turns raw Docker / Compose output into something a person can act on.
 * Each rule recognises one failure from the text Docker prints and says what
 * happened and what to do. Everything here is pure, so the rules are tested
 * against real error text.
 */

export interface Diagnosis {
  /** One-line explanation, replacing Docker's wording. */
  message: string;
  hint: string;
}

export interface DiagnoseContext {
  /** Published host port → the koonj setting that controls it, e.g. 8180 → ports.keycloak. */
  portSettings?: Readonly<Record<number, string>>;
  platform?: NodeJS.Platform;
}

type Rule = (text: string, context: DiagnoseContext) => Diagnosis | null;

const startDocker = (platform: NodeJS.Platform | undefined) =>
  platform === 'linux' ? 'Start it with `sudo systemctl start docker`, then try again.' : 'Start Docker Desktop, wait until it says it is running, then try again.';

const rules: Rule[] = [
  // Daemon down: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
  // Windows: "error during connect: ... open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified."
  (text, { platform }) =>
    /Cannot connect to the Docker daemon|Is the docker daemon running|error during connect|dockerDesktopLinuxEngine|docker_engine: The system cannot find/i.test(text)
      ? { message: 'Docker is not running.', hint: startDocker(platform) }
      : null,

  (text) =>
    /permission denied while trying to connect to the Docker daemon socket/i.test(text)
      ? {
          message: 'Your user is not allowed to use Docker.',
          hint: 'Add yourself to the docker group (`sudo usermod -aG docker $USER`), then log out and back in.',
        }
      : null,

  // Docker Hub anonymous pull limit: "toomanyrequests: You have reached your pull rate limit."
  (text) =>
    /toomanyrequests|pull rate limit|429 Too Many Requests/i.test(text)
      ? {
          message: 'Docker Hub refused the download: the pull rate limit was reached.',
          hint: 'Sign in to raise the limit (`docker login`), or wait a few hours and try again.',
        }
      : null,

  // "manifest for appsthatmatter/koonj-server:9.9.9 not found" / "failed to resolve reference ... not found"
  (text) => {
    const match = text.match(/(?:manifest for |failed to resolve reference "(?:docker\.io\/)?)([\w./-]+:[\w.-]+)"?[^\n]*not found|manifest unknown[^\n]*?([\w./-]+:[\w.-]+)/i);
    if (!match) return null;
    const image = match[1] ?? match[2] ?? 'an image';
    return {
      message: `The image ${image} is not published.`,
      hint: 'Check the version (`koonj config get version`), or choose another release with --release.',
    };
  },

  (text) =>
    /pull access denied|denied: requested access to the resource is denied|unauthorized: authentication required/i.test(text)
      ? { message: 'Docker was not allowed to download an image.', hint: 'Run `docker login` if the image is private, then try again.' }
      : null,

  // "Bind for 0.0.0.0:80 failed: port is already allocated"
  // "ports are not available: exposing port TCP 0.0.0.0:8180 -> 127.0.0.1:0: listen tcp 0.0.0.0:8180: bind: address already in use"
  (text, { portSettings }) => {
    if (!/port is already allocated|address already in use|ports are not available|Only one usage of each socket address/i.test(text)) return null;
    const port = Number(text.match(/(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|::):(\d+)/)?.[1] ?? Number.NaN);
    const setting = Number.isNaN(port) ? undefined : portSettings?.[port];
    return {
      message: Number.isNaN(port) ? 'A port Koonj needs is already in use.' : `Port ${port} is already in use by another program.`,
      hint: setting
        ? `Stop the other program, or move Koonj: koonj config set ${setting} <free port>`
        : 'Stop the other program, or change the port with `koonj config set ports.<service> <port>`.',
    };
  },

  (text) =>
    /no space left on device/i.test(text)
      ? {
          message: 'The disk Docker uses is full.',
          hint: 'Free space with `docker system prune` (removes unused images and containers), or give Docker Desktop a bigger disk.',
        }
      : null,

  // Docker Desktop for Mac/Windows: "Mounts denied: The path /opt/data is not shared from the host and is not known to Docker."
  (text) =>
    /Mounts denied|is not shared from the host|not known to Docker/i.test(text)
      ? {
          message: 'Docker Desktop is not allowed to use the data folder.',
          hint: 'Add it under Docker Desktop → Settings → Resources → File sharing, or choose another folder: koonj config set dataDir <path>',
        }
      : null,

  (text) =>
    /(dial tcp|TLS handshake timeout|i\/o timeout|no such host|net\/http: request canceled)/i.test(text)
      ? {
          message: 'Docker could not reach the image registry.',
          hint: 'Check your internet connection. Behind a proxy, set it in Docker Desktop → Settings → Resources → Proxies.',
        }
      : null,
];

export function diagnose(text: string, context: DiagnoseContext = {}): Diagnosis | null {
  for (const rule of rules) {
    const result = rule(text, context);
    if (result) return result;
  }
  return null;
}

/**
 * Explains why a service failed its health check from its last log lines.
 * Returns only a hint; the caller shows the lines themselves.
 */
export function diagnoseServiceLogs(service: string, logs: string, exitCode: number): string | null {
  if (exitCode === 137 || /OutOfMemoryError|Killed\b|oom-kill/i.test(logs)) {
    return 'It ran out of memory. Give Docker more (Docker Desktop → Settings → Resources), then run `koonj start`.';
  }
  const auth = logs.match(/password authentication failed for user "?([\w-]+)"?/i);
  if (auth) {
    return (
      `PostgreSQL rejected the password for "${auth[1]}". The database volume was created by an earlier install with different passwords. ` +
      'Restore that install\'s .env (from a backup), or start over with `koonj uninstall --purge` (deletes the data).'
    );
  }
  if (/ACCESS_REFUSED|Login was refused using authentication mechanism/i.test(logs)) {
    return 'RabbitMQ rejected the password. Its volume was created by an earlier install; restore that .env, or start over with `koonj uninstall --purge`.';
  }
  if (/Connection refused|UnknownHostException|Could not resolve host/i.test(logs)) {
    return `${service} could not reach another service. Run \`koonj status\` to see which one is down.`;
  }
  // Keycloak names the key file it was given; koonj-ui explains certificate problems in its own log.
  if (service === 'keycloak' && /\/etc\/koonj\/tls\/|https-certificate/i.test(logs)) {
    return 'Keycloak could not use its HTTPS certificate or key. It runs as user 1000, group 0, and must be able to read both files. Run `koonj doctor` to check them.';
  }
  if (service === 'koonj-ui' && /36-koonj-tls\.sh/.test(logs)) {
    return 'The console could not use its HTTPS settings. Run `koonj doctor` to check the certificate, and `koonj config get tls` to see the settings.';
  }
  if (service === 'keycloak' && /hostname|KC_HOSTNAME/i.test(logs)) {
    return 'Keycloak rejected its public URL. Check `koonj config get publicUrls.keycloak` and `koonj config get host`.';
  }
  return null;
}

/** Container names Compose mentions as unhealthy or exited, e.g. "container koonj-keycloak-1 is unhealthy". */
export function failedContainers(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/container ([\w.-]+-\d+) (?:is unhealthy|exited|has run to completion|is not running)/gi)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}
