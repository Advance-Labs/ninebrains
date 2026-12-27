# Host image

`image/build.sh` turns the pinned Ubuntu 24.04 cloud image into a Ninebrains host: a 200 GB
dynamic system disk, a 4 GB state disk, `seed.iso` and `SHA256SUMS`. amd64 only. To rent a server
and paste a file instead, see `docs/guide/cloud-host.md`; the seed here grew from that file.

## Build

1. Copy `image/host.env.example` to a file outside the repository and fill it in. It is read as
   data, never run. It may hold no private key and no token except the one-off Tailscale auth key
   (single-use, pre-approved, `tag:nb-host`, **not** ephemeral), and must say
   `TS_AUTHKEY_EPHEMERAL=false`.
2. Take `SERVER_SHA256` from `gh attestation verify` on your own computer.
3. On Linux with `qemu-img`, `xorriso`, `mke2fs`, `curl` and `sha256sum`:

   ```sh
   image/build.sh --host-env ~/nb-host.env --out ~/nb-image
   ```

   Elsewhere, from the repository root, with `image/Dockerfile`:

   ```sh
   docker build -t nb-image apps/workspace-server/image
   docker run --rm -v "$PWD:/repo" -v "$HOME/nb-image:/out" -v "$HOME/nb-host.env:/host.env:ro" \
     nb-image /repo/apps/workspace-server/image/build.sh --host-env /host.env --out /out
   ```

`ubuntu.lock` and `versions.lock` pin every download by SHA-256. Payloads stay in `<out>/payloads`
and are reused, so a rebuild from the stored directory runs without the network. First boot still
needs it: apt installs Tailscale, gh and the other packages (apt is not pinned).

`seed.iso` holds the Tailscale key until you detach it. Detach it after the first boot.

## What the host looks like

| User        | Holds                                                                          |
| ----------- | ------------------------------------------------------------------------------ |
| `admin`     | sudo, SSH key only                                                             |
| `dev`       | no sudo; workspace server (user unit), agents and their logins, lingering      |
| `nbfactory` | `/var/lib/ninebrains-factory/{state,secrets}`, `/run/ninebrains-factory`       |
| `nbtriage`  | `/var/lib/ninebrains-triage/secrets`; its unit stays off until a secret exists |

Everything the units execute is root-owned under `/opt/ninebrains/versions/<version>`, with a
root-owned `current` link: the server, `tools/node`, `tools/bin/claude`, `tools/bin/codex`, and the
phone app when `build.sh --mobile <dir>` was given. Factory and triage state and the audit log are
on the state disk. Without that disk the factory, triage and tailnet-status units do not start.

The factory appends its audit lines to `/var/log/ninebrains-audit/audit.log`, named by
`EMDASH_WS_AUDIT_LOG_PATH` in `/etc/ninebrains/factory.env`. Root owns the file and it is
`chattr +a`; the factory never creates it and does not start without it.

## Upgrade, roll back, check

The host never upgrades itself. As `admin`:

```sh
ws=/opt/ninebrains/versions/current/bin/emdash-workspace-server
sudo $ws doctor                                   # one line per check; `--audit` prints the audit log
sudo $ws upgrade <version> --sha256 <hash>        # the server, for the factory, triage and `dev`
sudo $ws upgrade --tools <versions.lock>          # Node, Claude Code and Codex
sudo $ws rollback                                 # back to before the last upgrade
```

Take the hash from `gh attestation verify` on your own computer. The host never reads a checksum
published next to the file, and there is no upgrade without a hash. `--base-url file:///<dir>` takes
the artifact from `<dir>/<version>/` instead of GitHub.

`upgrade` copies `factory.db` and `dev`'s databases (each as its owner, into a `pre-upgrade` folder
next to it), installs the new version side by side and runs its `factory --check`, which migrates
nothing. An upgrade refused up to here leaves the copies of the last one alone, so `rollback` still
works. Until then nothing has stopped. Then it stops the servers, copies the databases again, moves
`current` and starts the factory and triage. Once these have run for 10 seconds without a restart
(triage only if it has its token), it starts `dev`'s server, and waits until both servers answer with
the new version. Agent sessions in tmux keep running; the desktop reconnects.

If a step after the switch fails, it goes back by itself. `rollback` does the same on demand:

- a database is replaced by its copy only if its schema moved, and the output says which ones and
  between which times their writes are lost;
- every open escalation expires, because it may already have been answered;
- the copies serve one rollback. They are not backups.

The factory and triage go back first, whatever state `dev` is in. If only `dev`'s side fails, the
output says so, and running `rollback` again retries that side without stopping the factory.

A rollback does not fail on a triage that does not stay up on the old version either: it warns, and
`doctor` shows it.

If the machine stopped in the middle, or a rollback failed too, `doctor` says so and prints the
`rollback` command to run. It names the old version's own binary, because `current` may not work.

`upgrade --tools` keeps the server and takes a lock in the format of `image/versions.lock`. It refuses
a Claude CLI that loads or runs a tool when asked for none, which is how triage runs it. With the
triage token present the probe asks the model once (at most 10 cents). Without it, or when the model
does not answer, it only checks what the CLI loads, and prints a note that says so.

Old versions stay in `/opt/ninebrains/versions`. Remove one with `sudo rm -r` once `doctor` names
neither it as the version nor as the one `rollback` goes back to.

`doctor` exits 1 when a line says `FAIL`. Whether the Tailscale node is ephemeral is not visible from
the node; check that in the admin console.

## Boot test

```sh
image/boot-test.sh emdash-workspace-server-<version>-linux-x64.tar.gz /tmp/nb-boot
```

It builds with throwaway keys, boots in qemu (KVM when `/dev/kvm` is usable, otherwise TCG), runs
`boot-checks.sh`, reboots and checks again, then boots with the state disk detached. It forwards SSH
on `127.0.0.1:2228` (`NB_BOOT_SSH_PORT`). The server artifact must include the `factory` command.
Right after the build it runs `cloud-init schema --config-file` on the rendered user-data and stops
if that fails, so it needs `cloud-init` too.

Elsewhere, run it in the image built above. Keep the work directory in a volume (it holds a Unix
socket):

```sh
docker run --rm -v "$PWD:/repo:ro" -v nb-work:/work nb-image \
  bash /repo/apps/workspace-server/image/boot-test.sh /repo/<server-tarball> /work
```

On an arm64 machine this emulates x86-64. It took 15 minutes on a 4-CPU colima VM, and the guest
kernel panics now and then under multi-threaded emulation; run it again.

### Last full run

2026-12-24, at `0cdc9174f`, in the image above on an arm64 Mac (emulated, 12 minutes): the schema
check, first boot, reboot and the boot without the state disk all passed. The server artifact
`0.1.6-o01.3`, SHA-256 `99dd7890751b1210732f281cea3a42a1414bf6fe5160287277f9f940d5afcb05`, was built
from this branch merged with `sf/e-01` (`c85ae0f1a`), so the factory was the one that opens
`EMDASH_WS_AUDIT_LOG_PATH`. Its Linux `node_modules` were taken from `0.1.6-o01.2`. What `build.sh`
wrote, with throwaway keys (the hashes differ on every build):

| File                            |         Bytes | SHA-256                                                            |
| ------------------------------- | ------------: | ------------------------------------------------------------------ |
| `nb-host-0.1.6-o01.3.vdi`       | 1,896,645,120 | `7063b09863d3f17fbbb1385c300b9e068cf7268a56fbf809e6637a00ac5dc346` |
| `nb-host-state-0.1.6-o01.3.vdi` |    13,648,384 | `94c1e82cf47cc359a74583e6eb9989f4dc9832abf779ffe8c552d240c760ef73` |
| `seed.iso`                      |   547,651,584 | `7f2a06c05eb85e9d8714b278f4fd86c31761c2c920b290af3aabcce413d0ed5e` |
| `SHA256SUMS`                    |           261 | `78919adcb7a81e70190a063facc4aef9e4e390bb5407d0f57db22dccd13d5a1c` |
