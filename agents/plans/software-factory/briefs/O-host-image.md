# O: host image, installers and host operations

Stage C (O-03 later). **Owns:** `apps/workspace-server/host-setup/`, `apps/workspace-server/image/`
_(new)_, `apps/workspace-server/src/daemon/`,
`apps/workspace-server/src/commands/{backup,restore,upgrade,rollback,doctor}.ts`,
`apps/workspace-server/docs/`, `.github/workflows/release-workspace-server.yml`,
`.github/workflows/host-image.yml` _(new)_ (workflow files as patch files, swarm rule 12),
`docs/zephyr-host.md`. **Heavy:** yes for O-01, O-03, O-06. **Depends on:** C0-C (O-01, O-02,
O-04), O-01 (O-05, O-06), R-C and S0-c (O-03). PR #210's `cloud-init.yaml` is the starting seed:
rebase on it if merged, otherwise copy it into `image/` and say so; it is not a blocking dependency
(R5-25). **Tier:** high (critical for the workflow edits and the uid split).

Zephyr (VirtualBox VM `nb-host`) is the reference host. macOS (O-03) and WSL are best-effort: no
F-scenarios, never block a release; on them the factory runs as the same user as the agents, recorded
in `STATUS.md` Known limits. WSL keeps today's `setup-windows.ps1` behavior; the only WSL work is the
`setup-linux.sh` rename.

**O-01 Image.** `image/build.sh` (bash, `set -euo pipefail`, shellcheck clean):

- Inputs: `image/ubuntu.lock` (release, serial, URL, SHA-256 of the amd64
  `ubuntu-24.04-server-cloudimg-amd64.img`; amd64 only, R4-30), `image/versions.lock` (Node, Claude Code, Codex: version,
  URL and SHA-256 each), `image/seed/user-data.tmpl`, and a per-host `host.env` (hostname, `admin` and
  `dev` SSH public keys, desktop factory public key, optional one-off Tailscale auth key, pinned
  server version **and its SHA-256** (which Lucas took from `gh attestation verify` on his Mac,
  R5-10), gateway host name, VM RAM). Refuse a `host.env` with any
  private key or token other than the one-off Tailscale key, and **refuse** unless `host.env`
  declares that key `TS_AUTHKEY_EPHEMERAL=false` (single-use, pre-approved, tagged `tag:nb-host`,
  not ephemeral: an ephemeral node is deleted after it goes offline; R4-16).
- Verifies every hash, renders the seed (`user-data`, `meta-data`) into `seed.iso` (`cloud-localds`
  or `xorriso`), resizes the disk to a **200 GB dynamic** VDI (R5-18), and writes `out/nb-host-<ver>.vdi`, a 4 GB
  `out/nb-host-state-<ver>.vdi` and `SHA256SUMS`. No OVA and no qcow2: the boot test runs qemu on the
  VDI (`-drive format=vdi`) (decisions R1-24, R4-30).
- **State filesystem** (R4-18): the seed formats the state VDI (ext4, label `nb-state`) on first
  boot and mounts it at `/var/lib/ninebrains-state` (`nofail`); `/var/lib/ninebrains-factory`,
  `/var/lib/ninebrains-triage` and the audit log directory are bind mounts of its subdirectories
  (`x-systemd.requires=` the state mount), so every path stays as written and a full root disk never
  stops the factory writing. The factory, triage and tailnet-status units carry
  `RequiresMountsFor=/var/lib/ninebrains-state` (R5-18): with the state VDI missing they do not start,
  so no `factory.db` is ever created on the root filesystem. No ping leaves either (the factory
  sends them), so the dead-man check reports the missing ping, not `/fail`.
- **Users and custody** (decisions R1-1, R2-10, R3-16): `admin` (sudo, key-only SSH); `dev` (no
  sudo; runs the workspace server as a user unit **from the root-owned
  `/opt/ninebrains/versions/current`**, agent sessions with its own Claude and Codex logins, linger); `nbfactory`
  (system user, no login; owns `/var/lib/ninebrains-factory/{state,secrets}` 0700, the
  factory socket dir `/run/ninebrains-factory` 0700 (no `dev` access; root reaches it for `doctor`;
  R4-25), `factory.db`); `nbtriage` (system
  user, no login; owns `/var/lib/ninebrains-triage/secrets` 0700). **Everything the units execute is
  root-owned**: `/opt/ninebrains/versions/<ver>` root:root 0755 holds the server, its Node runtime, a
  Claude Code for triage and the built `apps/mobile` PWA, with a root-owned `current` link; the units
  use absolute `ExecStart` paths (no `PATH` lookup, `DISABLE_AUTOUPDATER=1`) and never point into
  `dev`'s home. The audit log is created by root with
  `chattr +a` and rotated by a root timer.
- **Units:** `ninebrains-factory.service` (`User=nbfactory`, `AmbientCapabilities=
CAP_NET_BIND_SERVICE` for the gateway's port 844 when the socket option is off,
  `OOMScoreAdjust=-900`, `MemoryMin=256M`, `MemoryHigh=384M`, `MemoryMax=512M`, `Restart=always`,
  `RestartSec=10`, `StartLimitIntervalSec=0` so a crash loop never parks the unit as failed);
  `ninebrains-triage.service` (`User=nbtriage`, hardening per P-04, `MemoryMax=768M`, same restart
  settings); both system units also get `NoNewPrivileges`, `ProtectSystem=strict` with explicit
  `ReadWritePaths`, `ProtectHome=yes`, `PrivateTmp`, `CapabilityBoundingSet` limited to what each
  needs, `SystemCallFilter=@system-service`, and `MemoryDenyWriteExecute` only if Node runs under it
  (test it); `dev`'s workspace-server user unit gets `Restart=always`; `dev`'s user slice gets
  `MemoryMax` = VM RAM − 2 GB, and the seed adds a **4 GB swap file** (R5-18); the seed installs the
  `gated.mjs` hook in `dev`'s `~/.claude` with a **1-slot** config; journald `SystemMaxUse=500M`; units log ids and reasons, never event bodies. A `dev`
  user timer reaps worktrees whose branch was merged or deleted upstream with `git worktree remove`,
  skipping any whose name matches a live tmux session (R4-30).
- **Tailnet status:** a root timer every dead-man period writes
  `/var/lib/ninebrains-factory/state/tailnet-status.json` (`tailnetStatusSchema`) from `tailscale
status --json` and `tailscale serve status --json` (R5-18); E-06 reads it.
- **Sysctl:** the seed pins `net.ipv4.ip_unprivileged_port_start=1024` in `/etc/sysctl.d/` (R3-23)
  so port 844 stays privileged whatever the distro default.
- **Packages:** `ufw` (tailscale0 + 22 only); tmux, git, rg; **Tailscale and gh from their signed apt
  repositories**, with those origins added to `unattended-upgrades` (security origin plus these two,
  `Automatic-Reboot "false"`, run window 04:00–05:00 via the apt timers' `OnCalendar`); apt is not
  pinned (stated); `virtualbox-guest-utils` for the `dev` backup shared folder when `host.env`
  says VirtualBox; Node, Claude Code (`DISABLE_AUTOUPDATER=1`) and Codex from `versions.lock` with
  checksum checks (no `curl | bash`) into the root-owned version dir; the server artifact via
  `setup-linux.sh --version <pinned> --sha256 <pinned>`, accepted **only** when its SHA-256 equals
  the hash pinned in `host.env` (R5-10: one trust path; the attestation is verified by Lucas on his
  Mac, no trusted root in the image, no `gh` in the trust path); never a checksum file from the same
  release (R3-3). Every payload the seed installs (server, Node, Claude Code, Codex, PWA) is stored
  alongside the image so a rebuild runs **offline**; a `dev` backup timer (O-04). Tailscale is installed with no operator set. A final cloud-init step deletes
  `/var/lib/cloud/instance/user-data.txt` and any copy of the Tailscale key. Rename `setup-wsl.sh` →
  `setup-linux.sh` with a compatibility wrapper.
- Tests: seed rendering unit tests; `cloud-init schema --config-file` on the rendered user-data (in
  Docker, 4 GB cap); a boot test that waits for `health` over the forwarded socket and checks the
  four uids, file ownership, that `dev` cannot write `/opt/ninebrains/**` (including Node, Claude
  Code and the PWA) or the `current` link, the sysctl value, that `dev` cannot bind port 844 or
  connect to `/run/ninebrains-factory`, the state filesystem and bind mounts, a boot with the state
  VDI detached (units not started, no `factory.db` on root), the hardening directives, the swap file,
  the tailnet-status file, and the pinned-hash check refusing a different artifact: **amd64 under KVM in `host-image.yml`** (TCG with a longer
  timeout when `/dev/kvm` is absent), booting the VDI directly. No arm64 or HVF boot test (R4-30).
- `doctor` checks the 2 GB reserve: factory, triage, `tailscaled` and the system fit outside `dev`'s
  slice (formerly F26, R5-25).

**O-02 VirtualBox installer.** `host-setup/setup-vbox.ps1` for Windows 10 Home + VirtualBox
(Zephyr): `VBoxManage createvm` + `modifyvm` (**10 GB RAM** default, `-MemoryMB`) + `storagectl` +
`storageattach` both VDIs and the seed ISO, `--cpus 2` and `--cpuexecutioncap` (default 80) so
`nb-host` never starves the `advlabs` runner VMs, a shared folder for `dev`'s `catalog.db` backups,
NAT with **one** port forward, the break-glass SSH `127.0.0.1:2228 → 22` (bound to loopback, as the
runner VMs use 2222–2227; Lucas reaches it with `ssh nb-host-admin`, ProxyJump `zephyr`, FIDO admin
key; R5-18), and autostart through an **S4U "Start nb-host VM" Task Scheduler task** at startup
running `VBoxManage startvm nb-host --type headless`, the pattern Zephyr already uses for its four
VMs (`docs/operating-system/systems/25-zephyr-host.md` in advance-labs; S0-d dropped). The
installer **changes no power setting**: it reads and reports Zephyr's sleep and
`NoAutoRebootWithLoggedOnUsers` state (R5-18). A `-DetachSeed` step (run after first boot) removes
the seed ISO. `-DryRun`, `-Uninstall`, idempotent. Pester tests for argument
handling, the generated `VBoxManage` command lines (including the loopback-only 2228 forward and no
other forward), the S4U task definition and the absence of any `powercfg` write, run on `ubuntu-24.04` in `host-image.yml`
with `pwsh`. Docs note that Windows 10 Home is past end of support on the reference host and that
forced Windows reboots stop the VM until autostart brings it back.

**O-03 macOS service and release (best-effort, after R-C).** `service install|uninstall|status` on
darwin writes `~/Library/LaunchAgents/dev.ninebrains.workspace-server.plist` (`RunAtLoad`,
`KeepAlive` `{SuccessfulExit: false}`, `AbandonProcessGroup` per S0-c, absolute paths, logs under the
state dir) plus a `newsyslog` rule, and uses `launchctl bootstrap|bootout gui/$UID`. Plist and
rotation text tested. Add darwin-arm64 to `release-workspace-server.yml` on a GitHub-hosted macOS
runner, plus H-07's `environment: release` lines, as a patch file. **Do not run the workflow.**

**O-04 `catalog.db` backups (R5-11; not critical, not heavy).** Only `dev`'s `catalog.db` is
backed up; `factory.db` and all trust state never are. A `dev` user timer runs `emdash-workspace-server
backup [--keep 14]` daily: SQLite `.backup` (online backup API) of `catalog.db` into the VirtualBox
shared folder mounted for `dev`, keeping 14 copies. `restore <file>` (as `dev`, server stopped)
copies one back. No encryption, no signing key, no liveness check: it is `dev`-level data and the
folder is `dev`-level trust. `doctor` reports the newest copy's age. A **quarterly restore drill**
runbook (O-05): restore the newest copy into a temp dir and open it. Tests with a temp dir and a fake
shared folder: round trip; keep-14 pruning; `factory.db` never touched (F21b).

**O-05 Workflow, docs and runbooks.** Every runbook row starts with `doctor`. `host-image.yml`
(patch file): `workflow_dispatch` only, GitHub-hosted `ubuntu-24.04`, SHA-pinned actions,
`contents: read`, the amd64 KVM boot test, the O-02 Pester tests, uploads the artifacts to the run
(no release). `release-workspace-server.yml` (patch file): build and bundle `apps/mobile` into the
server artifact; `actions/attest-build-provenance` (`id-token: write`, `attestations: write` on that
job only); publish versioned, immutable releases only (no in-place `channel` release rewrite). Rewrite `docs/zephyr-host.md` for the real Zephyr (Windows 10
Home, VirtualBox, `nb-host` VM) with WSL kept as the Windows 11 path, and a page
`apps/workspace-server/docs/host-image.md`. Runbooks:

- **Artifact retention:** after each build, copy the VDI, `seed.iso` inputs (minus secrets),
  `ubuntu.lock`, `versions.lock`, `SHA256SUMS` and every payload the seed installs into Zephyr
  storage; Actions artifacts expire. F16 rebuilds **offline** from that stored artifact and payloads.
- **Break-glass:** when the tailnet is down, `ssh nb-host-admin` (forward 2228, ProxyJump `zephyr`)
  reaches `admin`; then `doctor`, `tailscale status`, `systemctl status`.
- **Quarterly:** the `catalog.db` restore drill (O-04).
- **Routine:** every 90 days, bump `ubuntu.lock` to the current serial and rebuild once to prove the
  inputs still download.
- **Disaster recovery:** first delete the old `nb-host` node in the Tailscale admin console and
  mint a fresh single-use, pre-approved, tagged, **non-ephemeral** auth key into a new `host.env`
  (R3-24, R4-16); rebuild `nb-host` from the stored image and payloads; `doctor` must show
  MagicDNS name = configured gateway host = RP ID, node tagged, not ephemeral, key expiry off;
  restore the newest `catalog.db` copy as `dev`; `factory.db` **starts empty** with every monitor
  cursor at now (R5-11); then redo, in order: secrets (re-enter), triage token (**rotate**: revoke
  the old `claude setup-token`, make a new one), `authorize-desktop`, phones (re-pair), push (new
  VAPID key; phones resubscribe on pairing), `sendAllowed` per source. State plainly that after first boot the image
  is for recovery only; day-2 state comes from unattended upgrades and `upgrade`.
- **Reboot:** how to reboot `nb-host` safely when `rebootRequiredSince` is old.

**O-06 Pinned host version.** `emdash-workspace-server upgrade <ver> --sha256 <hash>`, run by `admin`
with sudo (Lucas takes the hash from `gh attestation verify` on his Mac; no hash, no upgrade; R5-10):
copy `factory.db` and `catalog.db` locally first (pre-upgrade copies, each as its owner, kept for
rollback only); install side by side under `/opt/ninebrains/versions/<ver>`; start the new binary in
`--check` mode (no migration) and health-check; only then migrate and switch the `current` link;
restart **both** the root units and `dev`'s workspace-server user unit; health-check again. The
artifact's SHA-256 must equal the given hash. If any step fails, roll back
automatically: restore the local pre-upgrade copy of every DB whose schema moved (each as its owner),
switch the link back, expire open escalations, and report the lost window (writes since the upgrade
started). `rollback` does the same on demand. `upgrade --tools` applies a new `versions.lock` (Node,
Claude Code, Codex) with the same pre-upgrade copies, health check and rollback, and refuses a Claude CLI that fails
F23's no-tools probe; the host reports `versionsLockAgeDays`. The host never upgrades itself; the seed pins the version.
`doctor` (the single entry point): one-shot status of units, versions, disk (root and state
filesystems), memory and the 2 GB reserve, swap, the newest `catalog.db` copy's age, Tailscale node
(tagged, ephemeral, key expiry, serve mapping) and that `dev` cannot run `tailscale cert`, `serve`
or `set`, dead-man, sources, triage, push health, and `--audit` to read the audit log. It reads the
factory's status over its Unix socket with sudo. Tests with temp version dirs and a fake health
check, including F21 and F21b.

**Done when:** `build.sh` produces both VDIs, the seed ISO and checksums from the pinned image in a
local run (record sizes and hashes); a `host.env` without `TS_AUTHKEY_EPHEMERAL=false` is refused; a lock entry with a wrong hash fails the build; the seed passes
the schema check; the boot test reaches `health` once and again after a reboot, with custody as
above, and the units refuse to start with the state VDI detached (F25 variant); Pester tests pass
(S4U task, 2228 forward, no power change); `catalog.db` backup/restore round-trips; upgrade (both
sides) with `--sha256`, a mismatched or missing hash refused, forced-failure auto-rollback from local
copies and `rollback` round-trip (F21, F21b);
`setup-wsl.sh` callers still work through the wrapper.
