---
title: Rent a cloud server as your host
description: >-
  Set up a rented Ubuntu server as the always-on machine for your sessions by pasting one file when
  you create it.
---

To share live sessions between computers, you need one machine that stays on. If you don't have
one, rent a small cloud server and paste the file below as its "user data" when you create it. It sets up everything except your sign-ins. Most providers accept this file:
Hetzner, DigitalOcean, Vultr, Linode, AWS and others.

You rent the server from the provider, under your own account. Ninebrains runs no service of its own,
and your code and logins stay on that server.

## What to rent

- **Ubuntu 24.04**, x86 or Arm.
- **At least 2 vCPU and 4 GB of memory.** Use 4 vCPU and 8 GB if your agents build or test large
  projects. Builds use more memory than the agents do.
- **About 40 GB of disk** or more. Each worktree carries its own dependencies.

## 1. Fill in the file

Copy this file and change the lines marked `CHANGE ME`:

```yaml
#cloud-config
# A Ninebrains host on a new Ubuntu 24.04 server. Paste this as the server's "user data".
#
# Change the two lines marked CHANGE ME. Everything else can stay as it is.

users:
  - name: dev
    shell: /bin/bash
    lock_passwd: true
    # No sudo: agents run as this user. Use the provider's root login for administration.
    ssh_authorized_keys:
      - ssh-ed25519 AAAA... you@laptop # CHANGE ME: each computer's public key, one per line

package_update: true
packages: [git, tmux, ripgrep, gh, curl, ca-certificates, openssh-server]

write_files:
  - path: /etc/ssh/sshd_config.d/10-ninebrains.conf
    content: |
      PasswordAuthentication no
      PermitRootLogin prohibit-password
  # Optional. Leave it empty to reach the server by its public address instead.
  - path: /root/tailscale-authkey
    permissions: '0600'
    content: '' # CHANGE ME (optional): a one-off, pre-approved Tailscale auth key

runcmd:
  - systemctl reload ssh || true
  - |
    key=$(cat /root/tailscale-authkey); rm -f /root/tailscale-authkey
    if [ -n "$key" ]; then
      curl -fsSL https://tailscale.com/install.sh | sh
      tailscale up --authkey "$key" --hostname ninebrains
    fi
  # The server runs as a systemd user service, which needs the user's manager running at boot.
  - loginctl enable-linger dev
  - systemctl start "user@$(id -u dev).service"
  - |
    sudo -iu dev sh -eu <<'EOF'
    base=https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server
    version=$(curl -fsSL "$base/channels/stable/protocol-9.json" |
      sed -n 's/.*"artifactVersion": *"\([^"]*\)".*/\1/p')
    curl -fsSL -o /tmp/setup.sh \
      https://raw.githubusercontent.com/Advance-Labs/ninebrains/v0.3.1/apps/workspace-server/host-setup/setup-wsl.sh
    sh /tmp/setup.sh --version "$version"
    curl -fsSL https://claude.ai/install.sh | bash
    EOF
```

- **SSH keys.** Add the public key of each computer that will connect, one per line (for example the
  contents of `~/.ssh/id_ed25519.pub`). The file turns off password logins, so without a key you
  cannot get in.
- **Tailscale auth key (optional).** With a key, the server joins your tailnet as `ninebrains` and
  you connect through Tailscale. Create a one-off, pre-approved key in the Tailscale admin console
  under **Settings → Keys**. Leave it empty to connect to the server's public address instead.

The file creates a user named `dev` with no sudo, because agents run as that user. Do
administration with the root login your provider gives you.

## 2. Create the server

Paste the file into the provider's user data field when you create the server:

| Provider | Field |
|---|---|
| Hetzner | **Cloud config** |
| DigitalOcean | **Advanced options → Add initialization scripts** |
| Vultr | **Cloud-Init User-Data** |
| AWS EC2 | **Advanced details → User data** |

Setup takes a few minutes after the server starts. When `ssh dev@<address>` lets you in, run
`cloud-init status --wait` there; it should end with `status: done`.

## 3. Sign in on the server

These logins belong to you, so the file cannot do them. Over SSH as `dev`:

```bash
claude        # sign in to Claude Code
gh auth login # sign in to GitHub
git config --global user.name "Your Name"
git config --global user.email you@example.com
```

For Codex, install it as its README describes, then run `codex login --device-auth`.

Clone your repositories under `/home/dev`.

## 4. Connect your computers

On each computer, add `dev@ninebrains` as a machine in Ninebrains. If you skipped Tailscale, use
`dev@<public address>` instead. Turn on tmux for the machine, then follow
[Work from several computers](several-computers.md).

## After setup

- **Close port 22 to the internet** if you use Tailscale. Allow only Tailscale in the provider's
  firewall. That way the server cannot be reached from the internet at all.
- **Updates.** When Ninebrains says the machine's workspace server needs an update, run this as
  `dev`, with the version from the
  [releases page](https://github.com/Advance-Labs/ninebrains/releases) (tags start with
  `workspace-server/`). Agents running in tmux keep running.

  ```bash
  curl -fsSL -o /tmp/setup.sh https://raw.githubusercontent.com/Advance-Labs/ninebrains/main/apps/workspace-server/host-setup/setup-wsl.sh
  sh /tmp/setup.sh --version <version>
  ```

  For Ubuntu's own updates, sign in as root and run `apt upgrade`.
- **Backups.** Copy `~/.ninebrains/workspace-server/state/catalog.db` regularly, as described in
  `docs/zephyr-host.md` under "Back up the shared lists". A provider snapshot also works.
- **Your API keys.** Every agent on the server can read files in `dev`'s home, so add only the keys
  your agents need.
