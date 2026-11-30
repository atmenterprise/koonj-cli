# Contributing to the koonj CLI

## Development

Requires Node.js 22+, and Docker for manual and end-to-end testing. Building the standalone binaries also needs [Bun](https://bun.sh).

```sh
npm install
npm run dev -- --help     # run from source
npm run check             # typecheck + lint + tests
npm run build             # compile to dist/
npm run build:binaries    # standalone executables in release/
npm run e2e               # install a real release on Docker, check it, remove it
```

To try an unreleased Koonj bundle, write a `manifest.json` next to the tarball and run `npm run dev -- install --manifest ./manifest.json`. Use your own `KOONJ_HOME` and `KOONJ_PROJECT_NAME` so it doesn't touch a real install.

### Layout

| Path | Purpose |
| --- | --- |
| `src/main.ts` | Entry point: applies `NO_COLOR`, then loads the CLI |
| `src/cli.tsx` | Argument parsing and command routing |
| `src/commands/` | One Ink screen per command, including the install wizard questions |
| `src/ui/` | Shared Ink components: task list, prompts, wizard |
| `src/plain.ts` | Commands that hand the terminal to another program or print JSON |
| `src/core/ops/` | The operations (install, upgrade, backup, config, mount, …). They report progress as task events and contain no UI code |
| `src/core/docker/` | Detect Docker/Compose and check versions; `Compose` wrapper (pull, up, ps, logs, down) |
| `src/core/bundle/` | Release manifest schema, download from an OCI registry (Docker Hub by default) or an https base, checksum verification and extraction |
| `src/core/config/` | Config schema, secret generation, `.env` derivation, `.env` reader/writer that keeps comments, three-way merge |
| `src/core/keycloak.ts` | Keycloak admin REST client and realm placeholder handling |
| `src/core/diagnose.ts` | Turns Docker errors and service logs into actionable messages |
| `src/core/redact.ts` | Masks known secrets in everything the CLI prints |
| `src/core/compat.ts`, `src/build-info.ts` | Which Koonj releases this CLI supports (generated from `package.json`) |
| `src/core/state/` | Install directory layout and `koonj.json` |
| `scripts/` | Binary build, e2e test, `install.sh` / `install.ps1` |

`src/core` has no UI code. Every module that shells out takes an injectable runner, so it can be tested without Docker.

### Tests

- **Unit tests:** `test/core/`. They cover config derivation across install scenarios, the `.env` merge, realm rendering, the OCI mirror, error diagnosis and redaction.
- **Snapshot tests:** `test/snapshots.test.tsx` records what each screen prints. After an intended change, update the snapshots with `npx vitest run -u` and review the diff.
- **End-to-end:** `npm run e2e` installs a real release with the built CLI. It checks that every service is healthy and that koonj-server answers through the console proxy. It also runs a backup and a restart, then removes everything.
  - `--manifest <path>` tests an unreleased bundle, and `--keep` leaves the stack running.
  - To test a binary, set `KOONJ_E2E_CLI=release/koonj-<version>-<os>-<arch>`.
  - It uses its own `KOONJ_HOME` and the Compose project `koonj-e2e`.
  - CI runs it on every push and pull request, and nightly (`.github/workflows/e2e.yml`).
  - While no Koonj release is published on GitHub or Docker Hub, CI skips it with a notice. `--skip-if-unreleased` does this, but only when every source answers 404; any other error fails the job. A run started by hand with a release always installs it.

### Release manifest and bundle

`src/core/bundle/manifest.ts` mirrors the manifest that `koonj/.github/workflows/cd.yml` publishes. Change the two together.

The same workflow pushes the bundle to Docker Hub (`appsthatmatter/koonj-cli`) with `oras`, using the media types in `src/core/bundle/oci.ts`. This is where the CLI downloads releases from: the koonj repository is private, so its GitHub Releases can't be fetched anonymously.

### Supported Koonj releases

Each CLI version declares which Koonj releases it can install, in `package.json`:

```json
"koonj": { "supportedBundles": ">=0.1.0 <1.0.0" }
```

`install` and `upgrade` refuse other releases and ask for a CLI update. When a Koonj release changes the bundle in a way this CLI doesn't handle (new required settings, new steps), narrow the range and release the CLI. `KOONJ_ALLOW_UNSUPPORTED=1` overrides the check, for testing release candidates.

## Releasing

Releases are made from GitHub Actions, never from a laptop. Open **Actions → Release → Run workflow**, keep the branch on `main`, and enter the version, for example `0.2.0`. Versions are bare, like Koonj's: no `v` prefix. `.github/workflows/release.yml` then:

1. Checks the version is new and not older than `package.json`. If it differs, it sets it in `package.json` and `src/build-info.ts` (as `npm version` would). It runs all checks, then commits the bump to `main` as `Release <version>`.
2. It builds binaries for macOS (arm64 and x64; signed ad hoc), Linux (x64 and arm64) and Windows (x64), and smoke-tests them.
3. It installs Koonj with the Linux binary on a real Docker host.
4. It creates the tag on the release commit and publishes the GitHub Release with the binaries, `SHA256SUMS.txt`, `install.sh` and `install.ps1`, then publishes `@appsthatmatter/koonj` to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers). There is no npm token: npm accepts the workflow's GitHub OIDC identity and adds provenance automatically.
5. It runs the published installers the way users do: `curl | sh` on Linux and macOS, and `irm | iex` in PowerShell 7 and Windows PowerShell 5.1.

The `…/releases/latest/download/install.sh` links always serve the newest stable release. Pre-release versions such as `0.2.0-rc.1` are marked as pre-releases on GitHub, so `latest` skips them. They are published to npm under `next`.

The tag is created only after every check passes. If a job fails before the tag exists, fix the problem on `main` and run the workflow again with the same version. If the tag exists but npm doesn't have the version (publishing to npm failed), run the workflow again with the same version too: it rebuilds from the tagged commit and finishes the release. Prefer a new run over **Re-run failed jobs**, which replays the workflow file of the original run.

One-time setup:

- **npm:** on npmjs.com, open `@appsthatmatter/koonj` → **Settings → Trusted publishing**, choose **GitHub Actions**, and enter organization `atmenterprise`, repository `koonj-cli`, workflow filename `release.yml`, and no environment. Allow **npm publish**, not only staged publishing. A new trusted publisher must publish within 2 days or it expires. npm no longer lets tokens bypass two-factor authentication for publishing, so don't add an `NPM_TOKEN` secret.
- **GitHub:** if `main` is protected, allow GitHub Actions to push to it, so the version bump can be committed.
