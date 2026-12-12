<p align="center">
  <img src="public/koonj-cli-logo.png" alt="koonj CLI logo" width="160" height="160">
</p>

<h1 align="center">koonj CLI</h1>

<p align="center">
  Install, configure and run <a href="https://github.com/atmenterprise/koonj">Koonj</a> on your own machine.<br>
  The only prerequisite is Docker.
</p>

<p align="center">
  <a href="https://github.com/atmenterprise/koonj-cli/actions/workflows/ci.yml"><img src="https://github.com/atmenterprise/koonj-cli/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/atmenterprise/koonj-cli/actions/workflows/e2e.yml"><img src="https://github.com/atmenterprise/koonj-cli/actions/workflows/e2e.yml/badge.svg" alt="E2E"></a>
  <a href="https://github.com/atmenterprise/koonj-cli/releases/latest"><img src="https://img.shields.io/github/v/release/atmenterprise/koonj-cli?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--2.0-blue" alt="License: GPL-2.0"></a>
</p>

---

```sh
curl -fsSL https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.sh | sh
koonj install
```

The CLI downloads a verified Koonj release and asks a few questions. It generates every password, starts the whole stack with Docker Compose and waits until each service is healthy. You don't need to edit any compose files or `.env` by hand.

Koonj installs on a laptop or a single server. It uses plain HTTP by default, and can [serve HTTPS](#https) with a certificate you provide.

## Contents

- [Requirements](#requirements)
- [Install the CLI](#install-the-cli)
- [Quick start](#quick-start)
- [Commands](#commands)
- [Configuration](#configuration)
- [HTTPS](#https)
- [Upgrades and backups](#upgrades-and-backups)
- [Automation and CI](#automation-and-ci)
- [Secrets](#secrets)
- [Troubleshooting](#troubleshooting)
- [Platform notes](#platform-notes)
- [How it works](#how-it-works)
- [Contributing](#contributing)

## Requirements

- **Docker.** Docker Desktop on macOS and Windows; Docker Engine or Docker Desktop on Linux. Docker 24+ and Compose 2.17+.
- **Memory.** At least 4 GB for Docker; 6 GB or more is recommended.
- **Disk.** About 5 GB free for the images and databases.
- **Free ports.** Defaults are 80 (console), 8180 (Keycloak) and 5432 (PostgreSQL, bound to this machine only). Add 5080 if you enable OpenObserve, and 443 and 8543 for HTTPS.

`koonj doctor` checks all of these before you install.

## Install the CLI

**macOS and Linux** (x64 or arm64):

```sh
curl -fsSL https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.sh | sh
```

**Windows** (PowerShell):

```powershell
irm https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.ps1 | iex
```

The scripts download the standalone binary for your platform (no Node.js needed) and check it against the release's `SHA256SUMS.txt` before installing it:
- On macOS and Linux it goes to `~/.local/bin/koonj`.
- On Windows it goes to `%LOCALAPPDATA%\Programs\koonj\koonj.exe`, which is added to your user PATH.

| Option | macOS / Linux | Windows |
| --- | --- | --- |
| Pin a version | `curl … \| KOONJ_VERSION=0.2.0 sh` | `$env:KOONJ_VERSION='0.2.0'; irm … \| iex` |
| Install elsewhere | `KOONJ_INSTALL_DIR=/usr/local/bin` | `$env:KOONJ_INSTALL_DIR='C:\Tools'` |

To update the CLI, run the script again.

**Other ways to install:**
- **npm** (Node.js 22+): `npm install -g @appsthatmatter/koonj`. To run without installing: `npx @appsthatmatter/koonj install`.
- **Manual download:** get the binary and `SHA256SUMS.txt` from [Releases](https://github.com/atmenterprise/koonj-cli/releases). On macOS, a binary downloaded with a browser is quarantined: run `xattr -d com.apple.quarantine koonj` first.

Alpine and other musl-based Linux distributions need the npm package.

## Quick start

```sh
koonj doctor     # check Docker and this machine
koonj install    # answer a few questions; Koonj starts when it finishes
koonj open       # open the console
```

When the install finishes, Koonj is running with these services:

| Service | Where |
| --- | --- |
| Koonj console and API | `http://localhost`, or the host and port you chose |
| Keycloak (sign-in) | `http://localhost:8180/admin`, user `admin` |
| koonj-server, transfer and notification workers, PostgreSQL, RabbitMQ | internal |
| OpenObserve (optional) | `http://localhost:5080/web` |

The realm comes with three accounts: `admin@`, `operator@` and `viewer@appsthatmatter.uk`. Their published default passwords are replaced during the install. The new ones are shown once at the end and saved to `~/.koonj/initial-credentials.txt`. To see the Keycloak admin password, run `koonj config get KEYCLOAK_ADMIN_PASSWORD --reveal`.

## Commands

| Command | What it does |
| --- | --- |
| `doctor [--json]` | Checks Docker and Compose versions, Docker memory, disk space, free ports and the data folder. Also checks Linux-containers mode on Windows and FUSE support on Linux. Exits 1 if any check fails |
| `install` | Interactive wizard, or `--yes` / `--config file.json` with `--host`, `--ui-port`, `--data-dir`, `--tls <mode>`, `--tls-cert-dir`, `--https-port`, `--openobserve <email>`, `--release <version>` |
| `start` · `stop` · `restart` | Start (waiting until healthy), stop, or restart the stack |
| `status [--json]` | Health of every service plus the URLs. Exits 3 when not fully running |
| `logs [service…] [-f] [--tail n]` | Service logs |
| `open` | Opens the console in your browser |
| `mount [--mount-point p]` | Mounts the catalog as a drive or folder on this computer. See [Mounting the catalog](#mounting-the-catalog) |
| `config get [key] [--reveal]` | Shows settings (`ports.ui`) or `.env` keys (`KOONJ_LOG_LEVEL`). Secrets are masked |
| `config set <key> <value> [--no-apply]` | Validates a change, updates the values that depend on it, and applies it to the running stack |
| `config edit` | Opens `.env` in `$EDITOR`, then validates it |
| `upgrade [--release v]` | Backs up, merges `.env`, pulls and restarts. If the new release fails to start, it offers to roll back |
| `backup` · `restore [file]` | Backs up the Koonj and Keycloak databases and the configuration, or restores them |
| `uninstall [--purge]` | Removes the containers but keeps data and settings for a reinstall. `--purge` also deletes the database volumes and settings |

Run `koonj --help` for every option. `koonj` on its own lists the commands and the Koonj releases this CLI supports.

## Configuration

### Install without questions

Pass flags, or a JSON file with `--config`. Flags take precedence over the file.

```sh
koonj install --yes --host koonj.lan --ui-port 8080 --data-dir /srv/koonj/data
```

```json
{
  "host": "koonj.lan",
  "ports": { "ui": 8080, "keycloak": 8180 },
  "dataDir": "/srv/koonj/data",
  "observability": { "enabled": true, "rootEmail": "ops@example.com" },
  "smtp": { "host": "smtp.example.com", "port": 587, "username": "koonj", "from": "koonj@example.com", "tls": "STARTTLS" },
  "smtpPassword": "…"
}
```

Use `localhost` for a laptop install: every port stays on this machine. With a host name or IP address, the console and Keycloak can be reached from other machines on the network. PostgreSQL is always bound to this machine only.

### Change settings later

```sh
koonj config get                      # all settings
koonj config set ports.ui 8081        # applies it: restarts what is needed, updates Keycloak's redirect URLs
koonj config set host 192.168.1.20
koonj config set KOONJ_LOG_LEVEL DEBUG
```

`config set` updates every value that depends on the one you changed. For example, changing `ports.ui` also updates the console URL, CORS and Keycloak's redirect URIs.

Some values can't be changed with `config set`:
- **Database, Keycloak and RabbitMQ passwords.** Those services keep their passwords inside their data volumes, so changing `.env` alone would lock Koonj out.
- **Values the CLI works out itself**, such as `KOONJ_PUBLIC_UI_URL`. It points you to the setting they come from instead.

## HTTPS

Koonj can serve the console, API and Keycloak over HTTPS. You provide the certificate; the CLI checks it, configures Koonj and keeps the URLs, CORS origins and Keycloak redirects in step. It does not issue or renew certificates. This needs a Koonj release with HTTPS support, and the CLI tells you if yours is too old.

| `tls.mode` | HTTP port | HTTPS port |
| --- | --- | --- |
| `http` (default) | Serves Koonj | Closed |
| `both` | Serves Koonj | Serves Koonj |
| `redirect` | Redirects to HTTPS | Serves Koonj |

### Turn it on

1. Put the certificate and key in a folder of their own, such as `~/.koonj/certs`. Don't use `~/.koonj/deployment`, because upgrades replace it.
   - `tls.crt`: your PEM certificate, followed by any intermediates. It must cover the hostname people use.
   - `tls.key`: its PEM private key, without a passphrase.
2. On Linux, let Keycloak read the key. It runs as user 1000, group 0:

   ```sh
   sudo chgrp 0 ~/.koonj/certs/tls.key && sudo chmod 640 ~/.koonj/certs/tls.key
   ```
3. Install with HTTPS, or turn it on in an existing install:

   ```sh
   koonj install --yes --host koonj.example.com --tls-cert-dir ~/.koonj/certs

   koonj config set tls.certDir ~/.koonj/certs
   koonj config set tls.mode redirect
   ```

The console is then at `https://koonj.example.com` and Keycloak at `https://koonj.example.com:8543`. Keycloak's plain HTTP port stays open on this machine only. Run `koonj config set tls.mode http` to go back.

Turning HTTPS on or off changes Keycloak's address, so everyone signs in again and API clients need new tokens. If you use Google or GitHub sign-in, update the callback URLs registered there.

In `both` mode, people can sign in over HTTP only from `http://localhost`, because browsers block it elsewhere. API clients can use HTTP from anywhere, but their credentials are then sent unencrypted.

### Settings

| Setting | Purpose |
| --- | --- |
| `ports.uiHttps`, `ports.keycloakHttps` | HTTPS ports (default 443 and 8543) |
| `tls.certFile`, `tls.keyFile` | File names in `tls.certDir` (default `tls.crt` and `tls.key`) |
| `tls.keycloakCertFile`, `tls.keycloakKeyFile` | A separate certificate for Keycloak, in the same folder. Used once both are set |
| `publicUrls.keycloak` | Keycloak's URL when it has its own hostname, such as `https://auth.example.com:8543` |
| `tls.hstsMaxAge` | Seconds for which browsers refuse HTTP, in `redirect` mode only. Set it last and start small, because browsers remember it |
| `tls.caBundle` | PEM file of private CAs to trust when Koonj connects to storage, mail servers, webhooks and identity providers |
| `tls.internalDir` | Folder with `ca.crt`, `tls.crt` and `tls.key`, to encrypt connections to the bundled PostgreSQL and RabbitMQ. The certificate must cover the names `postgres` and `rabbitmq` |

The same settings work in a `--config` file:

```json
{
  "host": "koonj.example.com",
  "tls": { "mode": "redirect", "certDir": "/srv/koonj/certs", "caBundle": "/srv/koonj/private-ca.crt" }
}
```

### Renew a certificate

Replace the files, then run `koonj restart`. `koonj doctor` warns 30 days before a certificate expires. Backups don't include certificates or keys.

### Behind your own HTTPS proxy

Leave `tls.mode` at `http`. Set `publicUrls.ui` and `publicUrls.keycloak` to the proxy's URLs, and `KOONJ_TRUSTED_PROXIES` to its IP address or CIDR range so that Koonj accepts its forwarded headers. Using `redirect` behind such a proxy causes a redirect loop.

### Test certificates

For local testing, an installed release includes a script that creates a throwaway CA and certificate (it needs OpenSSL). Trust the `ca.crt` it writes to avoid browser warnings:

```sh
~/.koonj/deployment/generate-dev-certs.sh -d ~/.koonj/certs koonj.lan
```

## Upgrades and backups

```sh
koonj upgrade                  # to the latest supported release
koonj upgrade --release 0.3.0
koonj backup                   # ~/.koonj/backups/koonj-backup-<time>.tar.gz
koonj restore                  # pick a backup; or: koonj restore <file>
```

An upgrade takes a backup first (skip it with `--no-backup`). It then merges your `.env` with the new release's template:
- Your changes and secrets are kept.
- New settings and changed defaults are added.

If the new release doesn't start, the CLI offers to roll back to the previous files and configuration.

Each CLI version supports a range of Koonj releases. If a release is newer than that range, `install` and `upgrade` ask you to update the CLI first.

## Automation and CI

- When `CI` is set, or stdout is not a terminal, the CLI never prompts. Progress is printed as one line per step.
- Commands that ask for confirmation (`upgrade`, `restore`, `uninstall`) need `--yes`. `install` uses its flags and `--config` file.
- Use `--json` for machine-readable output from `doctor`, `status` and `config get`.
- Exit codes: 0 success, 1 failure, 2 unknown command, 3 Koonj not fully running (`status`).
- Turn colours off with `NO_COLOR=1` or `--no-color`; force them on with `FORCE_COLOR=1`.

```sh
koonj install --yes --config koonj.json
koonj status --json | jq -r .overall      # running | starting | degraded | stopped
```

## Secrets

- Secrets are only stored in `~/.koonj/deployment/.env` (readable only by you), never in `koonj.json`.
- `config get` and the install review screen mask secrets unless you pass `--reveal`. Any secret that appears in an error, log excerpt or progress line is replaced with `••••••••`.
- The replaced account passwords are shown once, in an interactive terminal. They are always saved to `~/.koonj/initial-credentials.txt` (readable only by you), and never printed in CI. Move them to a password manager, then delete the file.

## Troubleshooting

Start with `koonj doctor` and `koonj status`.

The CLI recognises common Docker failures and says what to do instead of showing Docker's raw output:

| Problem | What the CLI tells you |
| --- | --- |
| Docker isn't running, or your user can't use it | How to start it, or how to join the `docker` group |
| A port is already in use | The setting to change, for example `koonj config set ports.keycloak 8181` |
| Docker Hub pull rate limit | Sign in with `docker login`, or wait |
| An image or release isn't published | Check the version, or choose another with `--release` |
| A certificate is missing, expired, or doesn't match its key | Which file is wrong. `koonj doctor` repeats the check |
| No network, a full disk, or a data folder Docker Desktop can't access | The setting or command that fixes it |

When a service fails its health check, the CLI shows the error lines from its log. It also explains the common causes: passwords that don't match an existing database volume, running out of memory, or a service it depends on being down. For the full log, run `koonj logs -f <service>`.

If Docker already has Koonj data from another install, for example from running the compose files by hand, `install` stops before changing anything. It explains how to keep that data, install alongside it (`KOONJ_PROJECT_NAME=koonj2`) or remove it.

To print stack traces for unexpected errors, set `KOONJ_DEBUG=1`.

## Platform notes

### Windows

- Use Docker Desktop with the WSL 2 backend and **Linux containers**. `koonj doctor` reports a failure if it's set to Windows containers.
- Paths such as `C:\Users\me\.koonj\data` are passed to Docker in the form Docker Desktop expects.

### macOS

- If the data folder is outside your home directory, add it under Docker Desktop → Settings → Resources → File sharing.

### Mounting the catalog

On Linux, the installer can also run the FUSE and SMB gateway containers. On any platform, `koonj mount` mounts the catalog on this computer through Koonj's host FUSE agent:
- **Mount point:** drive `K:` on Windows; `~/Koonj` on macOS and Linux.
- **Needs:** Java 21+, plus WinFsp on Windows or macFUSE on macOS.
- **HTTPS:** in `redirect` mode the agent connects over HTTPS, so this computer's Java must trust the certificate. For a private CA, import it into Java's trust store with `keytool`.
- **Setup:** the CLI copies the agent from the `koonj-fuse` image that matches your install and signs it in. Leave the command running; press Ctrl-C to unmount.

## How it works

The CLI configures and drives `docker compose`. It doesn't replace it.

1. **Download.** It gets a release's `manifest.json` and bundle (the compose files, `.env` template and Keycloak realm) from Docker Hub, where each release is published as the OCI artifact `appsthatmatter/koonj-cli:<version>`. Set `KOONJ_RELEASES_URL` to use another registry or an https mirror. The bundle is checked against its SHA-256 before use.
2. **Configure.** It turns your answers into a complete `.env`. It generates strong secrets and works out the values that must agree with each other: URLs, CORS, redirect URIs and bind addresses.
3. **Run.** It runs `docker compose` with the right files and profiles. The Koonj images (`appsthatmatter/koonj-*`) come from Docker Hub.

The deployment is an ordinary compose project, so `docker compose` in `~/.koonj/deployment` still works without the CLI.

```
~/.koonj/                  (change with KOONJ_HOME)
  koonj.json               install state and settings (no secrets)
  deployment/              the live compose project and its .env
  releases/<version>/      downloaded releases, used when upgrading
  data/                    default data folder
  backups/
  initial-credentials.txt  replaced account passwords (delete after saving them)
```

### Environment variables

| Variable | Purpose |
| --- | --- |
| `KOONJ_HOME` | Where Koonj is installed (default `~/.koonj`) |
| `KOONJ_PROJECT_NAME` | Docker Compose project name (default `koonj`); lets several installs run side by side |
| `KOONJ_RELEASES_URL` | Use only this release source: an `https://` mirror or `oci://<registry>/<repository>` |
| `KOONJ_DEBUG` | Show stack traces for unexpected errors |
| `CI` | Never prompt; print progress line by line |
| `NO_COLOR` / `FORCE_COLOR` | Turn colours off or on |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, tests and the release process.

## License

GPL-2.0. See [LICENSE](LICENSE).
