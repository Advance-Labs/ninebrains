#!/usr/bin/env bash
# First boot only, as root, from the seed ISO. Afterwards the image is for recovery: day-2 state
# comes from unattended upgrades and `upgrade`.
set -euo pipefail

seed=$1
payloads=$seed/payloads
# shellcheck disable=SC1091 # rendered by build.sh from validated values
. "$seed/host.conf"
opt=/opt/ninebrains/versions
version_dir=$opt/$SERVER_VERSION
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }

step "Root-owned files"
cp -R --no-preserve=mode,ownership "$seed/rootfs/." /
chmod 0755 /usr/local/lib/ninebrains/*.sh
install -m 0644 "$seed"/units/* /etc/systemd/user/

step "Packages"
install -m 0644 "$payloads/tailscale.gpg" /usr/share/keyrings/tailscale-archive-keyring.gpg
install -m 0644 "$payloads/gh.gpg" /usr/share/keyrings/githubcli-archive-keyring.gpg
echo 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main' \
  >/etc/apt/sources.list.d/tailscale.list
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main' \
  >/etc/apt/sources.list.d/github-cli.list
packages=(tmux git ripgrep jq ufw curl ca-certificates openssh-server unattended-upgrades tailscale gh)
if [ "$HYPERVISOR" = virtualbox ]; then packages+=(virtualbox-guest-utils); fi
apt-get update
apt-get -o DPkg::Lock::Timeout=600 install -y -o Dpkg::Options::=--force-confold "${packages[@]}"

step "State filesystem"
# A full root disk never stops the factory writing; without the state disk the units do not start.
mkdir -p /var/lib/ninebrains-state /var/lib/ninebrains-factory /var/lib/ninebrains-triage \
  /var/log/ninebrains-audit
# Nothing can be written to a mount point whose disk is missing.
chattr +i /var/lib/ninebrains-factory /var/lib/ninebrains-triage /var/log/ninebrains-audit
cat >>/etc/fstab <<'FSTAB'
LABEL=nb-state /var/lib/ninebrains-state ext4 nofail 0 2
/var/lib/ninebrains-state/factory /var/lib/ninebrains-factory none bind,nofail,x-systemd.requires=/var/lib/ninebrains-state 0 0
/var/lib/ninebrains-state/triage /var/lib/ninebrains-triage none bind,nofail,x-systemd.requires=/var/lib/ninebrains-state 0 0
/var/lib/ninebrains-state/audit /var/log/ninebrains-audit none bind,nofail,x-systemd.requires=/var/lib/ninebrains-state 0 0
FSTAB
systemctl daemon-reload
mount /var/lib/ninebrains-state
for dir in factory triage audit; do
  install -d -m 0755 -o root -g root "/var/lib/ninebrains-state/$dir"
done
mount /var/lib/ninebrains-factory
mount /var/lib/ninebrains-triage
mount /var/log/ninebrains-audit
install -d -m 0700 -o nbfactory -g nbfactory \
  /var/lib/ninebrains-factory/state /var/lib/ninebrains-factory/secrets
install -d -m 0700 -o nbtriage -g nbtriage /var/lib/ninebrains-triage/secrets
# Append-only, created by root: the factory can read it and add lines, nothing else.
if [ ! -e /var/log/ninebrains-audit/audit.log ]; then
  install -m 0660 -o root -g nbfactory /dev/null /var/log/ninebrains-audit/audit.log
fi
chattr +a /var/log/ninebrains-audit/audit.log

step "Server $SERVER_VERSION and tools"
artifact=emdash-workspace-server-$SERVER_VERSION-linux-x64.tar.gz
work=$(mktemp -d /var/tmp/nb-provision.XXXXXX)
mkdir -p "$work/mirror/$SERVER_VERSION" "$opt"
cp "$payloads/$artifact" "$work/mirror/$SERVER_VERSION/"
# One trust path: the hash from host.env. No checksum file from the release is ever read.
HOME=$work sh "$payloads/install.sh" --base-url "file://$work/mirror" \
  --version "$SERVER_VERSION" --sha256 "$SERVER_SHA256"
mv "$work/.ninebrains/workspace-server/versions/$SERVER_VERSION" "$version_dir"
mkdir -p "$version_dir/tools/bin" "$version_dir/tools/node"
tar -xJf "$payloads/node.tar.xz" -C "$version_dir/tools/node" --strip-components=1 --no-same-owner
install -m 0755 "$payloads/claude" "$version_dir/tools/bin/claude"
tar -xzf "$payloads/codex.tar.gz" -C "$work" --no-same-owner
install -m 0755 "$work/codex-x86_64-unknown-linux-musl" "$version_dir/tools/bin/codex"
# Its age is the tools' age; `upgrade --tools` replaces both.
install -m 0644 "$payloads/versions.lock" "$version_dir/versions.lock"
# A release carries the phone app already; `build.sh --mobile` replaces it.
if [ -d "$payloads/mobile" ]; then rm -rf "${version_dir:?}/mobile"; cp -R "$payloads/mobile" "$version_dir/mobile"; fi
# Everything the units execute is root's. The archive's own owners and write bits do not survive.
chown -R -h root:root "$version_dir"
chmod -R u=rwX,go=rX "$version_dir"
ln -sfn "$SERVER_VERSION" "$opt/current"
rm -rf "${work:?}"

step "Factory config"
install -d -m 0755 /etc/ninebrains
{
  echo "EMDASH_WS_FACTORY_ENABLED=true"
  # The chattr +a file above. The factory appends to it and never creates it.
  echo "EMDASH_WS_AUDIT_LOG_PATH=/var/log/ninebrains-audit/audit.log"
  echo "EMDASH_WS_TRIAGE_SOCKET_PATH=/run/ninebrains-triage/triage.sock"
  echo "EMDASH_WS_GATEWAY_LISTEN=$GATEWAY_LISTEN"
  echo "EMDASH_WS_GATEWAY_HOST=$GATEWAY_HOST"
  echo "EMDASH_WS_RP_ID=$GATEWAY_HOST"
  echo "EMDASH_WS_PINNED_SERVER_VERSION=$SERVER_VERSION"
  echo "EMDASH_WS_PINNED_SERVER_SHA256=$SERVER_SHA256"
  if [ -n "$VAPID_SUBJECT" ]; then echo "EMDASH_WS_VAPID_SUBJECT=$VAPID_SUBJECT"; fi
  if [ -n "$SENTINEL_APP_ID" ]; then echo "EMDASH_WS_SENTINEL_APP_ID=$SENTINEL_APP_ID"; fi
  if [ -d "$version_dir/mobile" ]; then echo "EMDASH_WS_MOBILE_DIST_DIR=$opt/current/mobile"; fi
} >/etc/ninebrains/factory.env

step "dev"
dev_uid=$(id -u dev)
as_dev() { runuser -u dev -- "$@"; }
# The layout the desktop looks for, pointing at the root-owned server.
root=/home/dev/.ninebrains/workspace-server
as_dev mkdir -p "$root/versions" "$root/run" /home/dev/.claude /home/dev/.config/systemd/user
as_dev ln -sfn "$version_dir" "$root/versions/$SERVER_VERSION"
as_dev ln -sfn "versions/$SERVER_VERSION" "$root/current"
# So the desktop's `service` commands see the unit and go through systemd.
as_dev ln -sfn /etc/systemd/user/ninebrains-workspace-server.service /home/dev/.config/systemd/user/
echo 1 | as_dev tee /home/dev/.ninebrains/gate-slots >/dev/null
if [ ! -e /home/dev/.claude/settings.json ]; then
  as_dev tee /home/dev/.claude/settings.json >/dev/null <<JSON
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "$opt/current/tools/node/bin/node /usr/local/lib/ninebrains/gate/claude-heavy-gate.mjs",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
JSON
fi
mkdir -p "/etc/systemd/system/user-$dev_uid.slice.d"
printf '[Slice]\nMemoryMax=%sM\n' "$((VM_RAM_MB - 2048))" \
  >"/etc/systemd/system/user-$dev_uid.slice.d/50-ninebrains.conf"
if [ "$HYPERVISOR" = virtualbox ]; then
  mkdir -p /mnt/nb-backups
  # The in-kernel vboxsf takes numeric ids only.
  echo "nb-backups /mnt/nb-backups vboxsf nofail,uid=$dev_uid,gid=$(id -g dev),dmode=700,fmode=600 0 0" >>/etc/fstab
  systemctl daemon-reload
  mount /mnt/nb-backups || echo 'warning: shared folder nb-backups is not attached'
fi

step "Services"
sysctl --system >/dev/null
systemctl daemon-reload
systemctl restart systemd-journald ssh apt-daily.timer apt-daily-upgrade.timer
ufw default deny incoming
ufw allow 22/tcp
ufw allow in on tailscale0
ufw --force enable
systemctl --global enable ninebrains-workspace-server.service \
  ninebrains-reap-worktrees.timer ninebrains-backup.timer
# Before the factory starts, so nothing else has factory.db open. A failure leaves a host that runs.
/usr/local/lib/ninebrains/authorize-first-desktop.sh "$DESKTOP_FACTORY_KEY" ||
  echo 'warning: the desktop was not authorized; run authorize-desktop as admin'
# --no-block: these are WantedBy=multi-user.target, which is itself waiting for cloud-init.
systemctl enable ninebrains-factory.service ninebrains-triage.service \
  ninebrains-tailnet-status.timer ninebrains-audit-rotate.timer
systemctl start --no-block ninebrains-factory.service ninebrains-triage.service \
  ninebrains-tailnet-status.timer ninebrains-audit-rotate.timer
loginctl enable-linger dev
# Restart, not start: a dev who signed in during provisioning already has a user manager, which
# would not pick up the units enabled above.
systemctl restart "user@$dev_uid.service"

step "Tailscale"
# No operator is set, so only root can run `tailscale serve`, `set` or `cert`.
if [ -s /root/tailscale-authkey ]; then
  timeout 120 tailscale up --authkey file:/root/tailscale-authkey --hostname "$NB_HOSTNAME" ||
    echo 'warning: tailscale up failed; join with a fresh key as admin'
fi

step "Forget the seed"
rm -f /root/tailscale-authkey /var/lib/cloud/instance/user-data.txt \
  /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instance/cloud-config.txt \
  /var/lib/cloud/instance/obj.pkl /run/cloud-init/instance-data-sensitive.json \
  /run/cloud-init/combined-cloud-config.json
touch /etc/cloud/cloud-init.disabled /etc/ninebrains/provisioned
echo 'Ninebrains host is ready. Detach the seed ISO now.'
