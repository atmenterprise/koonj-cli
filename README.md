# koonj CLI

Install, configure and run [Koonj](https://github.com/atmenterprise/koonj) on your own machine. The only prerequisite is Docker.

## Quick start

```sh
npx koonj doctor     # check Docker and this machine
npx koonj install    # answer a few questions; Koonj starts when it finishes
npx koonj open       # open the console
```

`install` generates every password and replaces the realm's published default account passwords. It shows the new ones once at the end.

## Commands

| Command | What it does |
| --- | --- |
| `doctor` | Checks Docker and Compose versions, Docker memory, disk space, free ports, the data folder, and FUSE support on Linux |
| `install` | Interactive wizard, or `--yes` / `--config file.json` with `--host`, `--ui-port`, `--data-dir`, `--openobserve <email>` |
| `start` · `stop` · `restart` | Start (waiting until healthy), stop, or restart the stack |
| `status [--json]` | Health of every service plus the URLs. Exits 3 when not fully running |
| `logs [service…] [-f] [--tail n]` | Service logs |
| `open` | Opens the console in your browser |
| `config get [key] [--reveal]` | Shows settings (`ports.ui`) or `.env` keys (`KOONJ_LOG_LEVEL`). Secrets are masked |
| `config set <key> <value> [--no-apply]` | Validates a change, re-derives the values that depend on it, and applies it to the running stack, including Keycloak's console URL |
| `config edit` | Opens `.env` in `$EDITOR`, then validates it |
| `upgrade [--release v]` | Backs up, three-way merges `.env`, pulls and restarts. If the new release fails to start, it offers to roll back |
| `backup` · `restore [file]` | `pg_dump` of the Koonj and Keycloak databases plus the config. Restore drops and recreates both databases |
| `uninstall [--purge]` | Removes the containers but keeps the data and settings for a reinstall. `--purge` also deletes volumes and settings. Your data folder and backups are never deleted |

`config set` refuses database, Keycloak and RabbitMQ passwords: those services keep their passwords inside their data volumes, so changing `.env` alone would lock Koonj out. It also refuses values the CLI derives itself, such as `KOONJ_PUBLIC_UI_URL`, and points you to the setting they come from.

## How it works

The CLI configures and drives `docker compose`. It does not replace it.

1. It downloads a release's `manifest.json` and the matching `koonj-cli-<version>.tar.gz` bundle from GitHub Releases, then verifies the checksum.
2. It turns a few answers (host, ports, data directory, optional observability/SMTP/FUSE) into a complete `.env`, generating strong secrets and deriving the values that must agree with each other.
3. It runs `docker compose` with the right files and profiles. The Koonj images (`appsthatmatter/koonj-*`) are pulled from Docker Hub.

The generated deployment is an ordinary compose project, so `docker compose` in `~/.koonj/deployment` keeps working even without the CLI.

```
~/.koonj/                 (override with KOONJ_HOME)
  koonj.json              install state and config (no secrets)
  releases/<version>/     pristine bundles, the merge base for upgrades
  deployment/             live compose project + generated .env (mode 0600)
  data/                   default data directory mounted into koonj-server
  backups/
```

## Development

Requires Node.js 22+ and Docker (for manual testing).

```sh
npm install
npm run dev -- --help     # run from source
npm run check             # typecheck + lint + tests
npm run build             # compile to dist/
```

| Path | Purpose |
| --- | --- |
| `src/cli.tsx` | Entry point: argument parsing and command routing |
| `src/commands/` | One Ink screen per command, including the install wizard questions |
| `src/ui/` | Shared Ink components: task list, prompts, wizard |
| `src/plain.ts` | Commands that hand the terminal to another program or print JSON |
| `src/core/ops/` | The operations (install, upgrade, backup, config, …). They report progress as task events and contain no UI code |
| `src/core/keycloak.ts` | Keycloak admin REST client for the post-install steps |
| `src/core/docker/` | Detect Docker/Compose and check versions; `Compose` wrapper (pull, up, ps, logs, down) |
| `src/core/bundle/` | Release manifest schema, download, checksum verification and extraction |
| `src/core/config/` | User config schema, secret generation, `.env` derivation, `.env` reader/writer that keeps comments |
| `src/core/state/` | Install directory layout and `koonj.json` |

`src/core` has no UI code. Every module that shells out takes an injectable runner, so it can be tested without Docker.

### Release manifest

`src/core/bundle/manifest.ts` mirrors the manifest that `koonj/.github/workflows/cd.yml` publishes. Change the two together.

### Environment

| Variable | Default |
| --- | --- |
| `KOONJ_HOME` | `~/.koonj` |
| `KOONJ_RELEASES_URL` | `https://github.com/atmenterprise/koonj/releases` |
| `KOONJ_PROJECT_NAME` | `koonj` (Compose project name; lets several installs run side by side) |
| `KOONJ_DEBUG` | unset (set it to show stack traces for unexpected errors) |

To test against a bundle that isn't released yet, write a `manifest.json` next to the tarball and run `koonj install --manifest ./manifest.json`.

## License

GPL-2.0. See [LICENSE](LICENSE).
