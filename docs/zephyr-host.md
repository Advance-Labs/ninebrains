# Set up an always-on host (Windows with WSL)

One computer, called Zephyr here, runs every terminal and agent. Your other computers connect to it
over SSH and show the same sessions. The server runs in Linux inside WSL2. For what you can do once it
is set up, see [Work from several computers](guide/several-computers.md).

Some of this has not been tried on Zephyr. See [What is proven](#what-is-proven) first.

## Before you start

- Windows 11 with WSL2 and Ubuntu: `wsl --install -d Ubuntu-24.04`. Choose a normal user, not root.
- systemd on in the distro. `/etc/wsl.conf` needs:

  ```ini
  [boot]
  systemd=true
  ```

  After changing it, run `wsl --terminate Ubuntu-24.04` in Windows.
- A Ninebrains checkout on the Linux disk:

  ```bash
  git clone --branch ninebrains/sync-gjlth https://github.com/Advance-Labs/ninebrains.git ~/ninebrains-src
  ```

  The branch must be on GitHub first. Leave out `--branch ninebrains/sync-gjlth` once this work is on
  `main`.

## 1. Set up WSL

Run as your normal user, not with `sudo`. The script asks for your password when it needs it. Add
`--dry-run` to either command to see every change first. Both are safe to run again.

**From a published release:**

```bash
cd ~/ninebrains-src/apps/workspace-server
sh host-setup/setup-wsl.sh --version <version>
```

**From a local archive**, for when nothing is published yet. Build it in WSL:

```bash
sudo apt-get update && sudo apt-get install -y build-essential python3 curl git
curl -fsSL https://get.pnpm.io/install.sh | sh -      # then open a new shell
cd ~/ninebrains-src
pnpm install --frozen-lockfile --ignore-scripts
cd apps/workspace-server
pnpm run package --target linux-x64 --version 0.1.6-local.1 --native --verify
sh host-setup/setup-wsl.sh \
  --tarball dist-artifacts/emdash-workspace-server-0.1.6-local.1-linux-x64.tar.gz
```

Raise the number after `local.` for each build. An installed version is never replaced.

With a local archive, keep the service running. If a computer cannot reach the server, it first
tries to install the published one, which fails while none exists. Start it by hand instead:
`systemctl --user start ninebrains-workspace-server`.

The script checks systemd, installs `tmux` and `openssh-server`, installs the server and its
service, turns on lingering so the service starts without a login, and prints what is left.

## 2. Keep WSL running

WSL stops a distro about 15 seconds after its last session closes, even when services are running
in it. A scheduled task holds one session open.

In PowerShell **as administrator**, signed in as the Windows user that owns the distro:

```powershell
cd \\wsl.localhost\Ubuntu-24.04\home\<user>\ninebrains-src\apps\workspace-server\host-setup
powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1 -Distro Ubuntu-24.04 -DryRun
powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1 -Distro Ubuntu-24.04
```

| Option | Effect |
|---|---|
| `-DryRun` | Prints every change and makes none |
| `-DisableSleep` | Turns off sleep and hibernation on AC power. Without it they are only reported |
| `-Credential (Get-Credential)` | Stores your Windows password with the task. Try it if WSL does not start before sign-in. Needs the command below |
| `-Uninstall` | Removes the task. Leaves sleep settings and the distro alone |

`-Credential` needs an object, which `-File` cannot pass. Use this form, and enter the password of
your Windows account, not a PIN:

```powershell
powershell -ExecutionPolicy Bypass -Command "& .\setup-windows.ps1 -Distro Ubuntu-24.04 -Credential (Get-Credential)"
```

`Bypass` applies only to that one PowerShell process. Windows blocks scripts by default, so calling the
script with `&` in your own window would fail. This command has not been run; it follows the
documented behavior of PowerShell.

## 3. Finish by hand

In WSL:

1. **Tailscale.** Install it inside WSL as its own machine, so computers reach WSL's SSH server and
   not the Windows one. Turn off key expiry for it in the admin console.

   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --hostname zephyr-wsl
   ```

2. **SSH keys.** Add each computer's public key to `~/.ssh/authorized_keys`.
3. **Sign in** to the tools agents use: `git config`, `gh auth login`, `claude`, `codex login`. Anyone
   who can reach this account can use them, so add only what agents need.
4. **Clone repositories** under your Linux home, not `/mnt/c`.

Then, on each computer, add `<user>@zephyr-wsl` as a machine in Ninebrains and turn on tmux for it.

## Check it

```bash
~/.ninebrains/workspace-server/current/bin/emdash-workspace-server service status
```

Expect `active: active`, `starts at boot: yes` and `health: ok`. Then restart Windows, do not sign in,
wait two minutes, and connect from another computer.

## When something is wrong

| Symptom | Try |
|---|---|
| Unreachable after a restart until you sign in to Windows | The task did not start WSL. Check its last result in Task Scheduler, then use `-Credential` |
| `Cannot reach the systemd user manager` | `systemctl status user@$(id -u)`. Use a normal login, not `sudo` or `su` |
| The service does not start | `journalctl --user -u ninebrains-workspace-server -n 50` |
| SSH reaches Windows instead of WSL | Use the WSL machine's Tailscale name. With mirrored networking, both servers compete for port 22 |

## Update or remove

Update: run `setup-wsl.sh` with the new version. Agents in tmux keep running; a chat session loses
the reply in progress.

### Go back to an earlier server

Do not use `setup-wsl.sh` for this. It ends with `service install`, which servers from before the
service do not have. The service itself starts whatever `current` points to, so switch that and
restart.

If the earlier version was published:

```bash
version=<earlier version>
curl -fsSL "https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server/$version/install.sh" |
  sh -s -- --version "$version"
systemctl --user restart ninebrains-workspace-server
```

`install.sh` downloads the checksum even for a version that is already installed. For a version you
built yourself, or without a network, switch to the installed copy directly:

```bash
ls ~/.ninebrains/workspace-server/versions
ln -sfn versions/<earlier version> ~/.ninebrains/workspace-server/current
systemctl --user restart ninebrains-workspace-server
```

Then check which version answers:

```bash
~/.ninebrains/workspace-server/current/bin/emdash-workspace-server status
```

- With a server from before the service, use `systemctl --user` instead of Start, Stop and Restart in
  Ninebrains. That server would start a second process that systemd does not manage.
- `catalog.db` stays where it is and the earlier server ignores it. Each computer shows its own lists
  until you update again.

Switching `current` back was run between two local builds of the same code, with the service running:
the earlier version answered, with the same lists. It has not been run with a server from before the
service, and neither has the download of a published version.

### Back up the shared lists

`~/.ninebrains/workspace-server/state/catalog.db` holds the projects, tasks and terminal names that
all computers share. **Nothing backs it up for you.** Make a copy before each server update.

Do not copy the file with `cp` while the server runs. Recent changes may still be in
`catalog.db-wal`. This command makes a complete copy without stopping the server, using the Node.js
that comes with it:

```bash
mkdir -p -m 700 ~/ninebrains-backups
~/.ninebrains/workspace-server/current/node -e '
  const { DatabaseSync } = require("node:sqlite");
  new DatabaseSync(process.argv[1], { readOnly: true }).prepare("VACUUM INTO ?").run(process.argv[2]);
' ~/.ninebrains/workspace-server/state/catalog.db ~/ninebrains-backups/catalog-$(date +%F-%H%M%S).db
```

A warning that SQLite is experimental is normal. Keep a copy on another computer too.

To restore a copy:

```bash
cd ~/.ninebrains/workspace-server/state
systemctl --user stop ninebrains-workspace-server
mkdir -p -m 700 ~/ninebrains-backups/replaced
mv catalog.db* ~/ninebrains-backups/replaced/
cp ~/ninebrains-backups/<copy>.db catalog.db
systemctl --user start ninebrains-workspace-server
```

Moving `catalog.db-wal` and `catalog.db-shm` away matters: SQLite would apply them to the older file.
[Work from several computers](guide/several-computers.md) says what a restore does to newer changes.

### Remove

```bash
~/.ninebrains/workspace-server/current/bin/emdash-workspace-server service uninstall
```

```powershell
powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1 -Distro Ubuntu-24.04 -Uninstall
```

Server data stays in `~/.ninebrains/workspace-server/`.

## What is proven

Checked on 2026-12-16 on a development PC: Windows 11, WSL2, Ubuntu 24.04, systemd 255, with a
temporary home and a separate systemd user manager. **Nothing here has run on Zephyr.**

| Assumption | Result |
|---|---|
| A scheduled task can start WSL before anyone signs in | **Unverified** |
| WSL stays up while only background services run | **False.** It stopped within 18 seconds of the last session closing, with `docker.service` active. The scheduled task is required |
| An open `wsl.exe` session keeps it up | Held for about 15 minutes; not tested for longer, or from a scheduled task |
| `tailscaled` in WSL works beside Tailscale on Windows | **Unverified** |
| `ssh2` socket forwarding works against WSL's `sshd` | **True** for a temporary `sshd` in WSL running without root (OpenSSH 9.6p1 and 10.4p1), from Windows and from Linux, through the app's own connection code to a real server. It fails when `sshd_config` has `AllowTcpForwarding no`, `AllowStreamLocalForwarding no` or `DisableForwarding yes`; `setup-wsl.sh` warns about these. Not tested against the system `sshd` |
| `KillMode=process` leaves tmux running | **True.** A terminal's tmux session kept its process id through stop and start, restart, `kill -9` of the server, and uninstall |
| The server artifact builds and runs | **True** for linux-x64 with `--native`. linux-arm64 and the Docker build are unverified |
| A server installed with `setup-wsl.sh --tarball` keeps the shared lists | **True.** A project, a task and the host id were the same after a service restart, a stop and start, an update, going back, and restoring a backup. `sudo` and the package step were simulated |
| Claude and Codex stay signed in under a lingering service | **Unverified** |
| Lingering starts the service at boot | **Unverified.** The command was only simulated |
