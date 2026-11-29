# koonj CLI

Install, configure and run [Koonj](https://github.com/atmenterprise/koonj) on your own machine. The only prerequisite is Docker.

Koonj installs on a laptop or a single server. It serves plain HTTP; TLS and public hostnames are out of scope for now.

## Install the CLI

macOS and Linux (x64 or arm64):

```sh
curl -fsSL https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.ps1 | iex
```

The scripts download the standalone binary for your platform (no Node.js needed) and check it against the release's `SHA256SUMS.txt` before installing it:
- On macOS and Linux it goes to `~/.local/bin/koonj`.
- On Windows it goes to `%LOCALAPPDATA%\Programs\koonj\koonj.exe`, which is added to your user PATH.

To pin a version, set `KOONJ_VERSION=0.2.0` (PowerShell: `$env:KOONJ_VERSION='0.2.0'`). To install somewhere else, set `KOONJ_INSTALL_DIR`. To update, run the script again.

With Node.js 22+ you can use npm instead: `npm install -g @appsthatmatter/koonj`. You can also download a binary from [Releases](https://github.com/atmenterprise/koonj-cli/releases) yourself. A binary downloaded with a browser on macOS is quarantined: run `xattr -d com.apple.quarantine koonj` first. Alpine and other musl-based Linux distributions need the npm package.

## Quick start

```sh
koonj doctor     # check Docker and this machine
koonj install    # answer a few questions; Koonj starts when it finishes
koonj open       # open the console
```

Without installing anything: `npx @appsthatmatter/koonj install`.

`install` generates every password and replaces the realm's published default account passwords. It shows the new ones once at the end.

## Commands

| Command | What it does |
| --- | --- |
| `doctor [--json]` | Checks Docker and Compose versions, Docker memory, disk space, free ports, the data folder, Linux-containers mode on Windows, and FUSE support on Linux. Exits 1 if any check fails |
| `install` | Interactive wizard, or `--yes` / `--config file.json` with `--host`, `--ui-port`, `--data-dir`, `--openobserve <email>` |
| `start` · `stop` · `restart` | Start (waiting until healthy), stop, or restart the stack |
| `status [--json]` | Health of every service plus the URLs. Exits 3 when not fully running |
| `logs [service…] [-f] [--tail n]` | Service logs |
| `open` | Opens the console in your browser |
| `mount [--mount-point p]` | Mounts the catalog on this computer through the bundle's host FUSE agent. Runs `run-koonj-fuse.ps1` on Windows (needs WinFsp) and `run-koonj-fuse.sh` elsewhere (macFUSE on macOS). Needs Java 21+. The agent JAR is copied out of the `koonj-fuse` image that matches the install |
| `config get [key] [--reveal]` | Shows settings (`ports.ui`) or `.env` keys (`KOONJ_LOG_LEVEL`). Secrets are masked |
| `config set <key> <value> [--no-apply]` | Validates a change, re-derives the values that depend on it, and applies it to the running stack, including Keycloak's console URL |
| `config edit` | Opens `.env` in `$EDITOR`, then validates it |
| `upgrade [--release v]` | Backs up, three-way merges `.env`, pulls and restarts. If the new release fails to start, it offers to roll back |
| `backup` · `restore [file]` | `pg_dump` of the Koonj and Keycloak databases plus the config. Restore drops and recreates both databases |
| `uninstall [--purge]` | Removes the containers but keeps the data and settings for a reinstall. `--purge` also deletes volumes and settings. Your data folder and backups are never deleted |

`config set` refuses database, Keycloak and RabbitMQ passwords: those services keep their passwords inside their data volumes, so changing `.env` alone would lock Koonj out. It also refuses values the CLI derives itself, such as `KOONJ_PUBLIC_UI_URL`, and points you to the setting they come from.

## Automation and CI

- When `CI` is set, or stdout is not a terminal, the CLI never prompts. Progress is printed as one line per step instead of a redrawn spinner. Commands that would ask for confirmation (`upgrade`, `restore`, `uninstall`) need `--yes`. `install` uses its flags and `--config` file.
- Use `--json` for `doctor`, `status` and `config get`. Exit codes: 0 success, 1 failure, 2 unknown command, 3 Koonj not fully running (`status`).
- Colours are off with `NO_COLOR=1` or `--no-color`, and forced on with `FORCE_COLOR=1`.

## Secrets

- Secrets are only stored in `deployment/.env` (mode 0600), never in `koonj.json`.
- `config get` masks them unless you pass `--reveal`, and so does the install review screen. Any secret that appears in an error, log excerpt or progress line is replaced with `••••••••`.
- `install` replaces the realm's published default passwords. The new ones are shown once in an interactive terminal and always saved to `~/.koonj/initial-credentials.txt` (mode 0600). In CI they are never printed, only the file path is. Move them to a password manager and delete the file. `uninstall --purge` deletes it too.

## When something goes wrong

The CLI recognises common Docker failures and says what to do instead of showing Docker's raw output:

- Docker not running, or your user not allowed to use it
- A port already in use. It names the setting to change, for example `koonj config set ports.keycloak 8181`
- The Docker Hub pull rate limit, or an image that isn't published
- No network, a full disk, or a data folder Docker Desktop isn't sharing

When a service fails its health check, the CLI shows the error lines from that service's log and explains common causes: wrong passwords for an existing volume, running out of memory, or a service it depends on being down.

`install` also refuses to start if Docker already has Koonj volumes under the same project name but there's no `.env` for them. This happens, for example, after running the assembly by hand. New passwords would be rejected by those volumes, so it tells you how to keep, separate or discard that data.

## Windows

Install Docker Desktop with the WSL 2 backend and Linux containers.
- Host paths such as `C:\Users\me\.koonj\data` are written to `.env` as `C:/Users/me/.koonj/data`, which is the form Docker Desktop's bind mounts accept.
- `koonj open` uses PowerShell's `Start-Process`.
- The FUSE and SMB gateway containers need a Linux Docker host. On Windows and macOS, use `koonj mount` instead. It mounts the catalog on drive `K:` by default.

## How it works

The CLI configures and drives `docker compose`. It does not replace it.

1. It downloads a release's `manifest.json` and the matching `koonj-cli-<version>.tar.gz` bundle from GitHub Releases, then verifies the checksum. If GitHub can't be reached, it uses the copy published as an OCI artifact on Docker Hub (`appsthatmatter/koonj-cli:<version>`). That copy is verified the same way.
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
  initial-credentials.txt replaced default passwords (mode 0600; delete after saving them)
```

## Development

Requires Node.js 22+ and Docker (for manual testing).

```sh
npm install
npm run dev -- --help     # run from source
npm run check             # typecheck + lint + tests
npm run build             # compile to dist/
npm run build:binaries    # standalone executables in release/ (needs Bun)
npm run e2e               # install a real release on Docker, check it, remove it
```

`npm run e2e -- --manifest ./manifest.json` tests an unreleased bundle, and `--keep` leaves the stack running. The e2e test uses its own `KOONJ_HOME` and the Compose project `koonj-e2e`, so it never touches a real install. CI runs it on every push and pull request, and nightly (`.github/workflows/e2e.yml`). It fails until a Koonj release with a CLI bundle is published.

Snapshot tests (`test/snapshots.test.tsx`) record what each screen prints. After an intended change, update them with `npx vitest run -u` and review the diff.

### Supported Koonj releases

Each CLI version declares which Koonj releases it can install, in `package.json`:

```json
"koonj": { "supportedBundles": ">=0.1.0 <1.0.0" }
```

`install` and `upgrade` refuse other releases and ask for a CLI update. `koonj` with no arguments shows the range. When a Koonj release changes the bundle in a way this CLI doesn't handle (new required settings, new steps), narrow the range and release the CLI. `KOONJ_ALLOW_UNSUPPORTED=1` overrides the check, for testing release candidates.

### Releasing

```sh
npm version 0.2.0         # updates package.json and src/build-info.ts, tags 0.2.0
git push --follow-tags
```

The tag starts `.github/workflows/release.yml`:
1. It checks the tag matches `package.json` and runs all checks.
2. It builds binaries for macOS (arm64, x64; signed ad hoc), Linux (x64, arm64) and Windows (x64), and smoke-tests them.
3. It installs Koonj with the Linux binary on a real Docker host.
4. It publishes the GitHub Release with the binaries, `SHA256SUMS.txt`, `install.sh` and `install.ps1`, then publishes `@appsthatmatter/koonj` to npm with provenance.
5. It runs the published installers the way users do: `curl | sh` on Linux (x64 and arm64) and macOS, and `irm | iex` in PowerShell 7 and Windows PowerShell 5.1.

The `…/releases/latest/download/install.sh` links always serve the newest stable release's scripts. Pre-release tags (`0.2.0-rc.1`) are marked as pre-releases on GitHub, so `latest` skips them. They are published to npm under `next`.

One-time setup: an `NPM_TOKEN` secret, an npm automation token that can publish to `@appsthatmatter`.

| Path | Purpose |
| --- | --- |
| `src/cli.tsx` | Entry point: argument parsing and command routing |
| `src/commands/` | One Ink screen per command, including the install wizard questions |
| `src/ui/` | Shared Ink components: task list, prompts, wizard |
| `src/plain.ts` | Commands that hand the terminal to another program or print JSON |
| `src/core/ops/` | The operations (install, upgrade, backup, config, …). They report progress as task events and contain no UI code |
| `src/core/keycloak.ts` | Keycloak admin REST client for the post-install steps |
| `src/core/docker/` | Detect Docker/Compose and check versions; `Compose` wrapper (pull, up, ps, logs, down) |
| `src/core/bundle/` | Release manifest schema, download from GitHub Releases or an OCI registry, checksum verification and extraction |
| `src/core/compat.ts` · `src/build-info.ts` | Which Koonj releases this CLI supports (generated from `package.json`) |
| `scripts/` | Binary build, e2e test, the `install.sh` / `install.ps1` installers |
| `src/core/config/` | User config schema, secret generation, `.env` derivation, `.env` reader/writer that keeps comments |
| `src/core/state/` | Install directory layout and `koonj.json` |

`src/core` has no UI code. Every module that shells out takes an injectable runner, so it can be tested without Docker.

### Release manifest

`src/core/bundle/manifest.ts` mirrors the manifest that `koonj/.github/workflows/cd.yml` publishes. Change the two together. The same workflow pushes the bundle to Docker Hub with `oras`, using the media types in `src/core/bundle/oci.ts`.

### Environment

| Variable | Default |
| --- | --- |
| `KOONJ_HOME` | `~/.koonj` |
| `KOONJ_RELEASES_URL` | GitHub Releases, then `oci://docker.io/appsthatmatter/koonj-cli`. Set an `https://` mirror or an `oci://<registry>/<repository>` to use only that |
| `KOONJ_ALLOW_UNSUPPORTED` | unset (`1` installs releases outside the supported range) |
| `KOONJ_PROJECT_NAME` | `koonj` (Compose project name; lets several installs run side by side) |
| `KOONJ_DEBUG` | unset (set it to show stack traces for unexpected errors) |
| `CI` | unset (when set: no prompts, line-by-line progress) |
| `NO_COLOR` / `FORCE_COLOR` | unset (turn colours off or on) |

To test against a bundle that isn't released yet, write a `manifest.json` next to the tarball and run `koonj install --manifest ./manifest.json`.

## License

GPL-2.0. See [LICENSE](LICENSE).
