# AGENTS.md

Guidance for coding agents working on the koonj CLI. For the full layout, tests and release process, see [CONTRIBUTING.md](CONTRIBUTING.md). For what users see, see [README.md](README.md).

## What this is

A TypeScript + React ([Ink](https://github.com/vadimdemedes/ink)) command-line tool. It downloads a Koonj release bundle, generates its `.env`, and drives `docker compose` to install, configure, upgrade, back up and remove Koonj on a laptop or single server. Docker is the only prerequisite for users.

- **Upstream:** Koonj itself lives in `../koonj` (repository `atmenterprise/koonj`). Its `.github/workflows/cd.yml` publishes the bundle and `manifest.json` to GitHub Releases (private) and to Docker Hub as the OCI artifact `appsthatmatter/koonj-cli`, which is where this CLI downloads from.
- **Distribution:** standalone Bun binaries (installed with `scripts/install.sh` / `scripts/install.ps1`) and npm (`@appsthatmatter/koonj`).
- **Scope:** local and single-server installs, over HTTP or Koonj's own HTTPS. The CLI configures HTTPS from certificates the user provides; it never issues, copies or renews them, and does not set up a reverse proxy.

## Commands

```sh
npm install
npm run check             # typecheck + lint + tests: run before you finish
npm run dev -- <command>  # run from source (tsx src/main.ts)
npm run build             # tsc → dist/
npm run build:binaries    # Bun executables → release/ (needs bun)
npm run e2e               # real install on Docker; slow (~5 min)
npx vitest run <file>     # one test file
npx vitest run -u         # update snapshots, only for intended output changes
```

Node 22+ is required, and CI tests on Node 22 and 24 on Ubuntu, macOS and Windows. To reproduce a Linux CI failure locally, run the check in a container:

```sh
tar --exclude=node_modules --exclude=dist --exclude=.git -cf - . | docker run --rm -i node:24 \
  sh -c 'mkdir /w && cd /w && tar -xf - && npm ci && npm run check'
```

## Architecture rules

- **`src/core/` has no UI code.** Operations live in `src/core/ops/`. They report progress by emitting `TaskEvent`s (`task(emit, id, label, fn)` in `src/core/tasks.ts`), and the Ink screens in `src/commands/` render them. Never import React or Ink in `src/core`.
- **All outside effects are injectable.**
  - Shell commands go through `Runners` (`src/core/exec.ts`).
  - HTTP goes through a `FetchLike`.
  - Operations take `Deps` (`src/core/ops/context.ts`).
  - Tests pass fakes, and must not need Docker or the network.
- **Drive Compose, don't replace it.** Use the `Compose` class (`src/core/docker/compose.ts`), never the Docker API. The deployment must stay an ordinary compose project that works without the CLI.
- **Values that must agree are derived, never hand-set.** Add new `.env` values to `deriveEnv` (`src/core/config/derive.ts`): URLs, CORS, redirect URIs, bind addresses, ports. `test/core/config/scenarios.test.ts` checks every derived key exists in the release's `.env.example` and round-trips. Update `test/fixtures/env.example` when upstream changes.
- **TLS mirrors upstream.** `tls.mode` is Koonj's `KOONJ_TLS_MODE`. `composeLayout` adds `docker-compose.tls.yml`, `docker-compose.tls-internal.yml` and `docker-compose.ca.yml` as needed, and `assertSupportsTls` rejects releases without them. Certificate files are checked in `src/core/ops/tls.ts`. The CLI always talks to Keycloak over its loopback HTTP port. The upstream rules are in `../koonj/docs/guide/DEPLOYMENT-GUIDE.md`.
- **User-facing errors are `KoonjError(message, hint, { details })`.** The message says what happened, the hint says what to do, and the details are supporting lines such as log excerpts. Docker failures are translated in `src/core/diagnose.ts`. Add a rule there, with a test using real Docker text, rather than special-casing at call sites.
- **Plain output vs Ink:**
  - Commands that hand the terminal to another program (`logs`, `config edit`, `mount`) or print JSON live in `src/plain.ts` and return an exit code.
  - Everything else is an Ink element routed from `src/cli.tsx`.

## Secrets: never print them

- Secrets live only in `deployment/.env` (mode 0600, written with `writeFileAtomic`), never in `koonj.json`, logs or snapshots.
- Register every secret you read or generate with `registerSecret` / `registerEnvSecrets` (`src/core/redact.ts`). Pass any text that may contain one through `redact()` before it reaches the terminal. `ErrorView`, `printError` and the task list already do this.
- Only explicit user requests may show secrets: `config get --reveal`, and the one-time credentials screen, which appears in a live terminal only (`useUi().liveOutput`).
- **Volume-bound secrets must never be regenerated.** PostgreSQL, Keycloak and RabbitMQ store their passwords in their volumes. Install and upgrade reuse existing secrets, and `config set` refuses to change them.

## Conventions

- **Modules:** ESM with NodeNext. Relative imports end in `.js`, even from `.ts` and `.tsx` files.
- **Compiler flags:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `verbatimModuleSyntax` are on.
  - Optional props: spread them conditionally (`...(x !== undefined && { x })`). Don't pass `undefined`.
  - Type-only imports use `import type`.
- **Validation:** zod 4 for every external input: config, state, manifests and the OCI registry.
- **Writing for users:** plain, active wording. Messages tell the user what to do next, for example ``Run `koonj start`.``
- **Unused variables:** prefix with `_`.

## Gotchas (each of these has bitten this project)

- **Never use the default Compose project name `koonj` in manual tests.** It can attach to the user's real volumes. Always set `KOONJ_HOME=<scratch dir>` and `KOONJ_PROJECT_NAME=koonj-e2e` (or similar), and tear down with `uninstall --purge --yes`. `npm run e2e` does this for you.
- **Linux port probing:** binding `127.0.0.1:p` while `0.0.0.0:p` is held fails on Linux, but not on macOS. Probe addresses one after the other (`probePort`).
- **Line endings:** `.gitattributes` forces LF. Fixtures are compared byte for byte, and `install.sh` must stay LF.
- **Colours:** chalk ignores `NO_COLOR`. `src/main.ts` maps it to `FORCE_COLOR=0` before the CLI is loaded. Keep that import order.
- **Ink in CI:** without a TTY, Ink prints only `<Static>` content as it goes; everything else appears at exit. That's why `TaskList` switches to an append-only log and `Heading` renders nothing when `liveOutput` is false. Test both modes (`UiProvider`).
- **Binaries have no `package.json`.**
  - The version and supported bundle range come from `src/build-info.ts`, which `scripts/sync-build-info.mjs` generates. Never edit it by hand.
  - `npm version` (which the Release workflow runs) regenerates it, and a test fails if it's stale.
  - `scripts/build-binaries.ts` stubs `react-devtools-core`; don't remove the stub.
- **Upstream contract:**
  - `src/core/bundle/manifest.ts` and the OCI media types in `src/core/bundle/oci.ts` mirror `../koonj/.github/workflows/cd.yml`. Change them together.
  - The supported Koonj releases are declared in `package.json` under `koonj.supportedBundles`.
- **The UI proxy forwards `/api/` and `/actuator/health` to koonj-server,** which has no published port. Health is `/actuator/health`, not `/api/actuator/health`.
- **Windows:** host paths go through `dockerHostPath` (`C:\x` becomes `C:/x`). The browser opens through PowerShell `Start-Process`. The FUSE and SMB containers are Linux-only; other platforms use `koonj mount`.

## Tests

- **Unit tests** go in `test/core/**`. Use fakes for runners and fetch, and use real error text and real fixtures (`test/fixtures/`) wherever possible.
- **Snapshots** (`test/snapshots.test.tsx`) strip ANSI codes. Keep paths in them platform-neutral.
- **Paths:** build expected paths with `join` / `resolve`. CI runs on Windows.
- **Ink renders** are slow under vitest. Give describe blocks that render the wizard or screens a `{ timeout: 30_000 }`.
- **`install.sh`** is tested by `test/install-script.test.ts` (skipped on Windows). It must stay POSIX `sh` and ASCII-only, so it works under dash and macOS's bash 3.2.

## Git and releases

- Commit or push only when asked. Never commit `.env` files, credentials or anything under `release/`.
- Releases are cut only from GitHub Actions: run the Release workflow (`.github/workflows/release.yml`) on `main` with a bare version such as `0.2.0`. It bumps the version, tags and publishes. Never create or push release tags locally. See CONTRIBUTING.md.
