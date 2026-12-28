# Host image

`image/build.sh` turns the pinned Ubuntu 24.04 cloud image into a Ninebrains host: a 200 GB
dynamic system disk, a 4 GB state disk, `seed.iso` and `SHA256SUMS`. amd64 only. To rent a server
and paste a file instead, see `docs/guide/cloud-host.md`; the seed here grew from that file.

## Build

1. Copy `image/host.env.example` to a file outside the repository and fill it in. It is read as
   data, never run. It may hold no private key and no token except the one-off Tailscale auth key
   (single-use, pre-approved, `tag:nb-host`, **not** ephemeral), and must say
   `TS_AUTHKEY_EPHEMERAL=false`. `build.sh` refuses unknown keys and bad values, and prints a note for
   each optional field that is empty: `DESKTOP_FACTORY_KEY`, `VAPID_SUBJECT` (notifications) and
   `SENTINEL_APP_ID` (the monitor's GitHub source).
2. Verify the released server on your own computer, and copy the printed hash to `SERVER_SHA256`. The
   host trusts only that hash, never a checksum file from the release.
   `--source-ref` is what refuses a build from any branch but `main`:

   ```sh
   version=<version>
   archive=emdash-workspace-server-$version-linux-x64.tar.gz
   gh release download "workspace-server/$version" --repo Advance-Labs/ninebrains --pattern "$archive"
   gh attestation verify "$archive" --repo Advance-Labs/ninebrains \
     --signer-workflow Advance-Labs/ninebrains/.github/workflows/release-workspace-server.yml \
     --source-ref refs/heads/main &&
     shasum -a 256 "$archive"
   ```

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
root-owned `current` link: the server with its phone app (`mobile/`), `tools/node`,
`tools/bin/claude` and `tools/bin/codex`. `build.sh --mobile <dir>` replaces the phone app. Factory and triage state and the audit log are
on the state disk. Without that disk the factory, triage and tailnet-status units do not start.

The factory appends its audit lines to `/var/log/ninebrains-audit/audit.log`, named by
`EMDASH_WS_AUDIT_LOG_PATH` in `/etc/ninebrains/factory.env`. Root owns the file and it is
`chattr +a`; the factory never creates it and does not start without it.

`GATEWAY_LISTEN` may be only `127.0.0.1:844` (default) or `/run/ninebrains-factory/gateway.sock`. `dev`
can take neither, and neither is on the network. Nothing publishes the gateway until an admin runs
`tailscale serve`; `doctor` says when the mapping is missing.

The first boot runs `authorize-first-desktop.sh` with the key from `host.env`, before the factory
starts. It writes the key to `/etc/ninebrains/desktop-factory.pub` and calls `authorize-desktop`, so
the audit log has it. From then on it refuses any other key, so a changed or replayed seed adds no
desktop. No program reads that file to decide who may connect. If the step fails, the boot goes on and
`/var/log/cloud-init-output.log` has a warning.

This is the image only. `host-setup/setup-linux.sh`, `setup-wsl.sh` and `setup-windows.ps1` install
`dev`'s workspace server and no factory, so they have no `host.env`. There is no macOS VM route; an
x86-64 VM elsewhere can use this image with `HYPERVISOR=none`.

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

On GitHub, dispatch the **Host Image** workflow (`host-image.yml`). It packages the server from the
chosen commit, runs this test under KVM on an `ubuntu-24.04` runner, runs the VirtualBox installer's
Pester tests, and keeps the disks, payloads and lock files for 7 days. It publishes nothing. There is
no seed in the upload, and its server is not attested, so build a real host with `build.sh` and a
released version. The workflow has not run yet.

### Last full run

2026-12-28, on `sf/gap-host` (server `0.1.6-gap.1`, built from the same tree), emulated on an arm64 Mac
in 18 minutes: every check passed, including the gateway on `127.0.0.1:844` only, the push key, the
GitHub App id, and the desktop key from `host.env`, before and after a reboot.

The run before, with the sizes and hashes of its files: 2026-12-24, at `0cdc9174f`, in the image above on an arm64 Mac (emulated, 12 minutes): the schema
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

## Windows with VirtualBox

`host-setup/setup-vbox.ps1` creates the `nb-host` VM from a built image (`-ImageDir`). Run it in an
elevated PowerShell on the Windows host, as the user that owns the VirtualBox VMs. Try it with
`-DryRun` first.

```powershell
powershell -ExecutionPolicy Bypass -File .\setup-vbox.ps1 -ImageDir C:\VMs\image -DryRun
powershell -ExecutionPolicy Bypass -File .\setup-vbox.ps1 -ImageDir C:\VMs\image
```

| Option | Effect |
|---|---|
| `-MemoryMB`, `-CpuExecutionCap` | VM memory (default 10240) and CPU cap in percent (default 80) |
| `-DetachSeed` | Run once the first boot has finished. Removes the VM's seed ISO |
| `-Uninstall` | Removes the startup task and the VM. Keeps the disks and backups. Refuses a VM that has snapshots: delete them in VirtualBox first |
| `-DryRun` | Prints every change and makes none |

- The VM gets one forward, `127.0.0.1:2228` to its SSH port. The installer stops if another VM
  already forwards 2228.
- `dev`'s backups go to the shared folder `nb-backups` (`C:\VMs\nb-host-backups`).
- The installer reports sleep and update-restart settings and changes neither.
- Windows 10 Home is past end of support, and it is what the reference host runs. A forced Windows
  restart stops the VM until the startup task brings it back.
- Running it again never replaces a disk. To rebuild from a new image, uninstall and move the old
  disks out of `C:\VMs\nb-host`.
- The VM folder and the backup folder are created for your user, Administrators and SYSTEM only. A
  folder that already exists is never changed: the installer refuses it when anyone else owns it or
  can reach it.

The tests (`host-setup/setup-vbox.Tests.ps1`, Pester 5 or later) fake VirtualBox and Windows, so they
run on Linux. The installer has not been run on a Windows host.

## Runbooks

After the first boot the image is for recovery only. Day-to-day changes come from unattended security
updates and from `upgrade`.

Every row starts with `doctor`, run as `admin`. It looks for backups in `/mnt/nb-backups`. For another
folder, put `EMDASH_WS_BACKUP_TARGET=<folder>` right after `sudo`.

```sh
sudo /opt/ninebrains/versions/current/bin/emdash-workspace-server doctor
```

| When | Do |
|---|---|
| The tailnet is down | `doctor` over [break-glass SSH](#break-glass-ssh) |
| `doctor` says a reboot is due, or `/run/reboot-required` is old | `doctor`, then [reboot](#reboot) |
| You built an image | `doctor` on the new host, then [keep what you built](#keep-what-you-built) |
| Every 90 days | `doctor`, then [bump the Ubuntu image](#bump-the-ubuntu-image-every-90-days) |
| Every quarter | `doctor` (age of the newest copy), then the [restore drill](catalog-backup.md#restore-drill-quarterly) |
| The VM or its disks are lost | `doctor` if it still answers, then [disaster recovery](#disaster-recovery) |

### Break-glass SSH

The installer forwards `127.0.0.1:2228` on the Windows host to the VM's SSH port. Reach it through the
Windows host, with the FIDO key that you gave `admin`:

```text
# ~/.ssh/config
Host nb-host-admin
  HostName 127.0.0.1
  Port 2228
  User admin
  ProxyJump zephyr
  IdentityFile ~/.ssh/<your FIDO admin key>
  IdentitiesOnly yes
```

```sh
ssh nb-host-admin
sudo /opt/ninebrains/versions/current/bin/emdash-workspace-server doctor
sudo tailscale status
systemctl status ninebrains-factory ninebrains-triage ninebrains-tailnet-status.timer
```

If this fails too, check on the Windows host that the VM runs: `VBoxManage list runningvms`. The
console log is `C:\VMs\nb-host\console.log`.

### Reboot

Updates never reboot the host on their own. A reboot ends every agent and terminal on it.

1. `doctor`.
2. **Pause** the factory in Mission Control, and let `dev`'s agents finish.
3. Pause the dead-man check, or it emails you.
4. `sudo systemctl reboot`.
5. Reconnect and run `doctor` again. Then resume the factory and the check.

### Keep what you built

Workflow artifacts expire, and downloads can disappear. After each build, keep everything needed to
build the same image again without the network. From the repository root, on the commit you built from:

```sh
out=~/nb-image
store=~/nb-host-store/<server version>
mkdir -p "$store"
cp -R "$out"/payloads "$out"/nb-host-*.vdi "$out"/SHA256SUMS "$store"/
# The build scripts, with ubuntu.lock and versions.lock.
git archive --format=tar.gz -o "$store/source.tar.gz" HEAD \
  apps/workspace-server/image apps/workspace-server/install.sh \
  tooling/scripts/gated.mjs tooling/scripts/gate-slots.mjs
sed 's/^TS_AUTHKEY=.*/TS_AUTHKEY=/' ~/nb-host.env >"$store/host.env"
docker save nb-image | gzip >"$store/nb-image.tar.gz"   # only if you build with Docker
```

Copy that folder to Zephyr's storage, outside `C:\VMs\nb-host`. Never keep `seed/` or `seed.iso`: they
hold the Tailscale key.

To build again from the store:

```sh
mkdir source && tar -xzf "$store/source.tar.gz" -C source
source/apps/workspace-server/image/build.sh --host-env new-host.env --out "$store"
```

With Docker, run `docker load -i "$store/nb-image.tar.gz"` first and mount `source` as `/repo`, as
under [Build](#build). The build needs no network. The VM's first boot still does, for apt.

### Bump the Ubuntu image every 90 days

This proves that the inputs still download.

1. `doctor`.
2. Pick the newest `release-<serial>` on <https://cloud-images.ubuntu.com/releases/noble/>. Put its
   serial, URL and the SHA-256 from its `SHA256SUMS` in `image/ubuntu.lock`.
3. Build into an **empty** `--out` folder, so that every payload is downloaded again.
4. Run the boot test, or the Host Image workflow on the branch. Merge, then
   [keep what you built](#keep-what-you-built).

The running host does not change. It gets Ubuntu updates from apt.

### GitHub sign-in for `dev`

Every agent on the host can use `dev`'s GitHub login. Code owner approval is what stops an agent from
landing its own work, so `dev` signs in **only** with the `nb-bot` builder token: a fine-grained token
that `nb-bot` owns, for the ninebrains repository, without workflow or administration permission.

- **Never use a token of your own account, however narrow.** Any agent could approve pull requests as
  you.
- **Never use the browser flow**, which is what plain `gh auth login` offers. It stores a broad token
  for whoever is signed in to that browser.

As `dev`, run this alone, paste the token, press Enter, then press Ctrl-D:

```sh
gh auth login --hostname github.com --git-protocol https --with-token
```

Then let git use it, and check whose it is:

```sh
gh auth setup-git --hostname github.com
gh api user --jq .login
```

The last command must print `nb-bot`. If it prints anything else, run `gh auth logout` and revoke that
token on GitHub.

### Disaster recovery

`factory.db` is never backed up. It **starts empty**: no phones, no push subscriptions, no permission
to send, and every monitor source starts from now.

1. Run `doctor` if the old host still answers. Shut it down.
2. In the Tailscale admin console, **delete the old `nb-host` node**. Otherwise the new one gets
   another name, and phones and the desktop cannot use it.
3. Mint a new auth key: single-use, pre-approved, tagged `tag:nb-host`, **not** ephemeral. Put it in a
   new `host.env`, with `TS_AUTHKEY_EPHEMERAL=false`.
4. Build again from [the store](#keep-what-you-built).
5. On Windows, run `setup-vbox.ps1 -Uninstall`, move the old disks out of `C:\VMs\nb-host`, and run
   `setup-vbox.ps1 -ImageDir <folder>`. The backups stay in `C:\VMs\nb-host-backups`.
6. After the first boot, run `setup-vbox.ps1 -DetachSeed` and delete `seed.iso`.
7. Run `doctor`. It must show that the MagicDNS name, the gateway host and the RP ID are the same, and
   that the node is tagged, not ephemeral, with key expiry off.
8. As `dev`, [restore](catalog-backup.md) the newest `catalog.db` copy. Sign in to Claude and Codex
   again, and to GitHub [with the `nb-bot` builder token only](#github-sign-in-for-dev), never with a
   token of your own account.
9. Redo these, in this order:
   1. **Secrets.** Enter each one again as `admin`: paste the value, then press Ctrl-D.

      ```sh
      sudo install -m 0600 -o nbfactory -g nbfactory /dev/stdin /var/lib/ninebrains-factory/secrets/<name>
      ```

   2. **Triage token: rotate it.** Revoke the old `claude setup-token` token and make a new one. Enter
      it the same way with owner and group `nbtriage`, as
      `/var/lib/ninebrains-triage/secrets/claude-triage-token`. Then
      `sudo systemctl restart ninebrains-factory ninebrains-triage`.
   3. **Gateway.** `sudo tailscale serve --bg --https=443 http://127.0.0.1:844`. **Desktop:** the first
      boot authorized the key in `host.env`. For another one, run the command its Devices page shows.
   4. **Phones.** Pair each one again.
   5. **Push.** The host makes a new VAPID key, and phones subscribe again when they pair.
   6. **Sending.** Turn on `sendAllowed` again for each monitor source that may send.
10. Run `doctor` once more.
