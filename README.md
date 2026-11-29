# koonj CLI

Install, configure and run [Koonj](https://github.com/atmenterprise/koonj) on your own machine. The only prerequisite is Docker.

> **Status:** Phase 1 (scaffolding). The core modules are in place and tested. The user-facing commands (`install`, `start`, `status`, …) arrive in Phase 2.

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
| `src/cli.tsx` | Entry point: argument parsing, renders the Ink app |
| `src/app.tsx` | Root Ink component |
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

## License

GPL-2.0. See [LICENSE](LICENSE).
