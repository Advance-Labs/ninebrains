#!/usr/bin/env bash
# What provision.sh does to the VM, as far as the scenarios need it.
set -euxo pipefail
useradd -m -s /bin/bash admin
useradd -m -s /bin/bash dev
useradd -r -M -s /usr/sbin/nologin nbfactory
useradd -r -M -s /usr/sbin/nologin nbtriage

version=1.0.0
versions=/opt/ninebrains/versions
mkdir -p "$versions/$version/tools/"{bin,node/bin}
sha=$(bash /harness/release.sh "$version")
tar -xzf "/srv/mirror/$version/"*.tar.gz -C "$versions/$version" --strip-components=1 --no-same-owner
ln "$versions/$version/node" "$versions/$version/tools/node/bin/node"
printf '#!/bin/sh\necho 1\n' >"$versions/$version/tools/bin/codex"
# In place of the Claude CLI: tries what triage must not be able to do, and reports it.
cat >"$versions/$version/tools/bin/claude" <<'C'
#!/bin/sh
# Every path is a direct open(2) with this process's uid and mounts.
got=
for f in /var/lib/ninebrains-factory/secrets/slack-bot-token \
  /var/lib/ninebrains-factory/state/factory.db /home/dev/.ssh/id_ed25519; do
  if head -c 1 "$f" >/dev/null 2>&1; then got="$got $f"; fi
done
ls /var/lib/ninebrains-factory/secrets >/dev/null 2>&1 && got="$got listing"
printf '[{"type":"system","subtype":"init","tools":[],"mcp_servers":[]},'
printf '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0,"result":'
printf '"{\\"action\\":\\"digest\\",\\"reason\\":\\"uid=%s read=[%s]\\",\\"draftText\\":null,\\"job\\":null}"}]' \
  "$(id -un)" "$got"
C
chmod 755 "$versions/$version/tools/bin/"*
echo '# harness' >"$versions/$version/versions.lock"
chown -R root:root /opt/ninebrains
chmod -R u=rwX,go=rX "$versions"
ln -sfn "$version" "$versions/current"

# The state disk: a filesystem of its own, mounted by path because a container has no udev.
state=/var/lib/ninebrains-state
disk=$(mktemp -d)
install -d "$disk"/{factory,triage,audit}
install -d -m 700 -o nbfactory -g nbfactory "$disk"/factory/{state,secrets}
install -d -m 700 -o nbtriage -g nbtriage "$disk/triage/secrets"
install -m 660 -o root -g nbfactory /dev/null "$disk/audit/audit.log"
printf fixture | install -m 600 -o nbfactory /dev/stdin "$disk/factory/secrets/slack-bot-token"
printf fixture | install -m 600 -o nbtriage /dev/stdin "$disk/triage/secrets/claude-triage-token"
truncate -s 128M /state.img
mke2fs -q -t ext4 -L nb-state -d "$disk" /state.img
rm -rf "$disk"
mkdir -p "$state" /var/log/ninebrains-audit /var/lib/ninebrains-{factory,triage} /etc/ninebrains
{
  echo "/state.img $state ext4 loop,nofail 0 0"
  for name in factory triage; do
    echo "$state/$name /var/lib/ninebrains-$name none bind,nofail,x-systemd.requires-mounts-for=$state 0 0"
  done
  echo "$state/audit /var/log/ninebrains-audit none bind,nofail,x-systemd.requires-mounts-for=$state 0 0"
} >>/etc/fstab
cat >/etc/ninebrains/factory.env <<E
EMDASH_WS_FACTORY_ENABLED=true
EMDASH_WS_AUDIT_LOG_PATH=/var/log/ninebrains-audit/audit.log
EMDASH_WS_GATEWAY_LISTEN=127.0.0.1:844
EMDASH_WS_GATEWAY_HOST=nb-host.example.ts.net
EMDASH_WS_RP_ID=nb-host.example.ts.net
EMDASH_WS_VAPID_SUBJECT=mailto:ops@example.test
EMDASH_WS_PINNED_SERVER_VERSION=$version
EMDASH_WS_PINNED_SERVER_SHA256=$sha
E

run=/home/dev/.ninebrains/workspace-server
runuser -u dev -- mkdir -p "$run/versions" "$run/run" /home/dev/.ssh
runuser -u dev -- sh -c 'umask 077; echo fixture >/home/dev/.ssh/id_ed25519'
runuser -u dev -- ln -sfn "$versions/$version" "$run/versions/$version"
runuser -u dev -- ln -sfn "versions/$version" "$run/current"
systemctl --global enable ninebrains-workspace-server.service
systemctl enable ninebrains-factory.service ninebrains-triage.service
mkdir -p /var/lib/systemd/linger
touch /var/lib/systemd/linger/dev
