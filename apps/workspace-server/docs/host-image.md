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

2026-12-24, at `2a420d978`, in the image above on an arm64 Mac (emulated, about 30 minutes): the
schema check, first boot, reboot and the boot without the state disk all passed. Server artifact
`0.1.6-o01.2` (`pnpm run package --target linux-x64`), SHA-256
`c69ca5ce3cb50aad97babf85098a898b02c07dc88da35a46f40afb518205eca3`. What `build.sh` wrote, with
throwaway keys (the hashes differ on every build):

| File                              |         Bytes | SHA-256                                                            |
| --------------------------------- | ------------: | ------------------------------------------------------------------ |
| `nb-host-0.1.6-o01.2.vdi`         | 1,896,645,120 | `f424670c2269ad38c6d2e56918af748aa5fb668d2e1fcbde5aa354e7e3b68d67` |
| `nb-host-state-0.1.6-o01.2.vdi`   |    13,648,384 | `d009d3e97bc446dddcd652b2f696611e44e2aeead5ca678755f9a6ab123d6e12` |
| `seed.iso`                        |   547,647,488 | `adec2bfd77827da5777a2762eac7d592354e235e648df1ff30d8dd66dfb276aa` |
| `SHA256SUMS`                      |           261 | `7c53ceec9c932ec995f60ab94f9efdf5f50037a58f1b8caf7314ab286747f129` |
