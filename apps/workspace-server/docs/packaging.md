# Workspace Server Packaging

The workspace server is distributed as a self-contained archive for each supported operating
system and architecture. A remote machine does not need Node.js, npm, pnpm, or the Emdash
monorepo installed.

## Supported Targets

- `linux-x64`
- `linux-arm64`
- `darwin-arm64`

Darwin artifacts must be built on a matching Darwin host. Linux artifacts are built with Docker
Buildx, so either Linux architecture can be produced from a supported Docker host.

## Build an Artifact

Run the packaging command from `apps/workspace-server/` and provide one or more targets:

```bash
pnpm run package --target darwin-arm64
pnpm run package --target linux-x64 --target linux-arm64
```

On Linux, `--native` builds for the current architecture without Docker:

```bash
pnpm run package --target linux-x64 --native --verify
```

It needs a C++ compiler, `make` and `python3`, and the result needs the build machine's glibc or a
newer one. Use it for a host you build on, not for releases.

Add `--mobile <dir>` to ship a built phone app in the artifact as `mobile/`. Releases do. From the
repository root:

```bash
pnpm exec nx build @emdash/mobile
cd apps/workspace-server
pnpm run package --target linux-x64 --mobile ../mobile/dist
```

Add `--verify` to smoke-test each finished archive:

```bash
pnpm run package --target darwin-arm64 --verify
pnpm run package --target linux-x64 --verify
```

Darwin verification extracts the archive into a temporary directory and runs the daemon's
`start`, `status`, and `stop` commands with an isolated socket. Linux verification runs the same
sequence in `debian:bookworm-slim`, where no host Node.js installation is available. With `--native` it runs
directly on the host.

The packaging process:

1. Bundles the server and every worker listed in `src/gateway/worker-manifest.ts`, with all
   pure-JavaScript dependencies emitted into the entry files or shared chunks.
2. Installs only `node-pty`, `better-sqlite3`, `@parcel/watcher`, and their runtime dependencies for
   the target platform. Linux native modules are compiled in the Docker builder; Darwin modules
   are installed with the downloaded target Node.js runtime.
3. Downloads the pinned ripgrep release for the target, verifies its repository-owned SHA-256,
   and copies `rg` plus its license files into the artifact.
4. Downloads the official Node version pinned by the repository's `.nvmrc`, verifies it against
   Node's published `SHASUMS256.txt`, and copies its `node` executable into the artifact.
5. Writes the launcher and manifest, then creates the archive under `dist-artifacts/`.
6. Writes a sibling `<archive>.sha256` file suitable for `sha256sum -c` verification.

Artifact URLs are immutable. Once an archive has been published for a workspace-server version,
that version must never be rebuilt with different contents. Any change that affects the packaged
artifact requires a version bump in `apps/workspace-server/package.json` before publication. The
desktop installer deliberately treats an existing `versions/<version>/` directory as final.

## Publish a Release

Ninebrains publishes the server as GitHub releases. A release asset's URL is
`releases/download/<tag>/<file>`, so each directory of the layout the desktop expects is a tag:

```text
workspace-server/<version>   install.sh, and an archive and .sha256 per target
```

`.github/workflows/release-workspace-server.yml` builds the phone app and packages it with the server
for `linux-x64` and `linux-arm64`, smoke-tests both, runs `install.sh` against the staged files,
attests the archives and publishes the version. Then it checks what GitHub serves, attestation
included. Only the attest job can sign and only the publish job can write to the repository; neither
checks out or installs anything. The workflow runs only when someone dispatches it, from `main` or
`release/*`, on a commit with a green `ci-ok`.

Before you install a version on a host, verify its attestation and pin its SHA-256:
[host image](host-image.md#build). Hosts take only versions built from `main`.

**Stable** uses the version in `apps/workspace-server/package.json`. **Canary** raises the patch and
adds the run number: `0.1.0` becomes `0.1.1-canary.<run>`.

1. Raise `version` in `apps/workspace-server/package.json` and merge to `main`. Skip for canary.
2. Dispatch:

   ```bash
   gh workflow run release-workspace-server.yml --ref main -f channel=stable
   ```

Rules the workflow relies on:

- **Never "Latest".** The desktop updater reads `/releases/latest`. Every server release is a
  prerelease with `latest=false`, and the last step fails if one became Latest anyway. Do not edit
  these releases into normal ones.
- **Versions are immutable.** The workflow refuses a published version and rewrites nothing, so
  GitHub's immutable-releases setting can be on. `install.sh` treats an installed
  `versions/<version>/` as final.
- **Channel pointers are frozen.** `workspace-server/channels/<channel>` used to be edited in place
  to name the newest version, which immutable releases forbid. The desktop still reads it when it
  installs a server on a machine by itself, so it gets the last version the pointer named, and fails
  for a protocol major that never had a pointer. Install newer versions by hand, as below.
- **A failed publish** is repeated with **Re-run failed jobs**, which reuses the same artifacts. Do
  not re-run all jobs.

The target list and runners come from `releaseTargets` in `scripts/package-helpers.ts`. Staging is in
`scripts/github-release.ts`.

To install a version by hand:

```bash
version=<version>
curl -fsSL "https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server/$version/install.sh" |
  sh -s -- --version "$version"
```

## Publish to Local Minio

The Docker remote dev loop uses the same layout with S3 objects, and publishes to the local minio
service from `docker-compose.yaml`:

```bash
pnpm run dev:remote
```

For manual iteration after minio is running, package one Linux target and publish the newest
matching artifact:

```bash
EMDASH_WS_DEV_VERSION=0.1.0-dev.manual pnpm run package --target linux-arm64
pnpm run upload:dev
```

`upload:dev` points the S3 uploader at `http://localhost:9000/emdash-releases` with the local minio
credentials. It defaults to the host's Linux target, picks the newest matching artifact under
`dist-artifacts/`, uploads `workspace-server/<version>/<artifact>` and its `.sha256` sidecar, then
advances the selected channel pointer. `pnpm run dev:remote` publishes both channel pointers for its
dev artifact. Pass `--version` and `--target` when you need an explicit override.

Downloaded Node archives are cached under `~/.cache/emdash/workspace-server/`. Set
`EMDASH_WS_PACKAGE_CACHE_DIR` to use another cache directory.

## Artifact Layout

```text
emdash-workspace-server/
  bin/emdash-workspace-server
  bin/rg
  node
  dist/
    index.mjs
    <ten worker>.mjs
    <shared chunks>.mjs
  licenses/
    ripgrep/
      COPYING
      LICENSE-MIT
      UNLICENSE
  node_modules/
    <native packages and runtime dependencies>
  manifest.json
```

The POSIX shell launcher resolves the artifact relative to its own path, exports the packaged app
version as `EMDASH_WS_APP_VERSION`, selects the bundled `bin/rg` through
`EMDASH_WS_RIPGREP_PATH`, and executes `dist/index.mjs` with the bundled Node runtime. The archive
may therefore be extracted to any directory. Source development runs do not set the ripgrep
override and continue to resolve `rg` from `PATH`.

`manifest.json` records the package name and version, workspace-server protocol version, target OS
and architecture, and bundled Node and ripgrep versions.

## Linux Compatibility

Linux artifacts use the official glibc-linked Node.js distribution and native modules built on
Debian Bookworm. The bundled ripgrep executable uses its upstream static musl target, but the
complete workspace-server artifact is still intended for glibc-based Linux hosts. Alpine and other
musl-based systems are not supported; a separate musl build pipeline would be required for those
hosts.

See `docker-remote.md` for the bare SSH container used to exercise installation and socket
forwarding with these artifacts.
