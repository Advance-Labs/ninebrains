#!/usr/bin/env bash
# Run by boot-test.sh inside the guest, as root. One line per check; exits 1 if any failed.
# shellcheck disable=SC2329,SC2016 # helpers run through check(); quotes are for the inner shell
set -uo pipefail
opt=/opt/ninebrains/versions
rc=0
check() { # check <description> <command...>
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then echo "ok   $what"; else echo "FAIL $what"; rc=1; fi
}
not() { ! "$@"; }
is() { [ "$($1 2>/dev/null)" = "$2" ]; }
as_dev() { runuser -u dev -- "$@"; }
owns() { is "stat -c %U:%G:%a $1" "$2"; }
families() { systemctl show -p RestrictAddressFamilies --value "$1" | tr ' ' '\n' | sort | xargs; }
prop() { is "systemctl show -p $2 --value $1" "$3"; }

check 'four distinct uids' test "$(for u in admin dev nbfactory nbtriage; do id -u "$u"; done | sort -u | wc -l)" = 4
check 'factory state is 0700 nbfactory' owns /var/lib/ninebrains-factory/state nbfactory:nbfactory:700
check 'factory secrets are 0700 nbfactory' owns /var/lib/ninebrains-factory/secrets nbfactory:nbfactory:700
check 'triage secrets are 0700 nbtriage' owns /var/lib/ninebrains-triage/secrets nbtriage:nbtriage:700
check 'factory.db belongs to nbfactory' is 'stat -c %U /var/lib/ninebrains-factory/state/factory.db' nbfactory
check 'socket dir is 0700 nbfactory' owns /run/ninebrains-factory nbfactory:nbfactory:700
append_only() { lsattr /var/log/ninebrains-audit/audit.log | cut -d' ' -f1 | grep -q a; }
check 'audit log is append-only' append_only
check 'the factory can read the audit log' runuser -u nbfactory -- test -r /var/log/ninebrains-audit/audit.log
# The file the running factory was told to use, written the way it writes: its user, its mounts.
factory_pid=$(systemctl show -p MainPID --value ninebrains-factory)
audit=$(tr '\0' '\n' <"/proc/$factory_pid/environ" | sed -n 's/^EMDASH_WS_AUDIT_LOG_PATH=//p')
as_factory() { nsenter -t "$factory_pid" -m -- runuser -u nbfactory -- "$@"; }
check 'the factory is pointed at the append-only audit log' test "$audit" = /var/log/ninebrains-audit/audit.log
check 'the factory can add an audit line' as_factory sh -c "echo '{\"check\":1}' >>'$audit'"
check 'the line lands in the append-only log' grep -qx '{"check":1}' /var/log/ninebrains-audit/audit.log
check 'the factory cannot truncate the audit log' not as_factory sh -c ": >'$audit'"
check 'the factory cannot remove the audit log' not as_factory rm -f "$audit"
# Without the setting, E-01's writer makes this directory as soon as the factory starts.
check 'the factory keeps no audit log of its own' test ! -e /var/lib/ninebrains-factory/state/audit
# Rotate that line, then try the result as the factory.
/usr/local/lib/ninebrains/audit-rotate.sh
check 'the audit log is append-only after a rotation' append_only
check 'the factory can add an audit line after a rotation' as_factory sh -c "echo '{\"check\":2}' >>'$audit'"
old=$(find /var/log/ninebrains-audit -name 'audit.log.*' | head -n 1)
check 'the factory can read a rotated audit log' runuser -u nbfactory -- test -r "$old"
check 'the factory cannot write a rotated audit log' not runuser -u nbfactory -- sh -c ": >>'$old'"
check 'the factory unit can write its secret store' as_factory test -w /var/lib/ninebrains-factory/secrets
check 'everything under /opt/ninebrains is root:root' is 'find /opt/ninebrains ! -user root -print -quit' ''
check 'dev cannot write anything under /opt/ninebrains' is "runuser -u dev -- find -H /opt/ninebrains ! -type l -writable -print -quit" ''
check 'dev cannot move the current link' not as_dev ln -sfn /tmp "$opt/current"
check 'server, node, claude and codex are installed' \
  test -x "$opt/current/node" -a -x "$opt/current/tools/node/bin/node" -a -x "$opt/current/tools/bin/claude" -a -x "$opt/current/tools/bin/codex"
check 'the tools have their versions.lock' test -s "$opt/current/versions.lock"
check 'the pinned claude runs' as_dev env DISABLE_AUTOUPDATER=1 "$opt/current/tools/bin/claude" --version
check 'unprivileged ports start at 1024' is 'sysctl -n net.ipv4.ip_unprivileged_port_start' 1024
check 'dev cannot bind port 844' not as_dev "$opt/current/node" -e \
  "require('net').createServer().on('error',()=>process.exit(1)).listen(844,()=>process.exit(0))"
check 'dev cannot connect to the factory socket' not as_dev "$opt/current/node" -e \
  "require('net').connect('/run/ninebrains-factory/status.sock').on('error',()=>process.exit(1)).on('connect',()=>process.exit(0))"
check 'the factory socket is there' test -S /run/ninebrains-factory/status.sock
# What host.env asked for, in the running factory and without a manual step.
in_env() { tr '\0' '\n' <"/proc/$factory_pid/environ" | grep -qxE "$1"; }
check 'the factory has its push contact' in_env 'EMDASH_WS_VAPID_SUBJECT=mailto:.+@.+'
check 'push has its key' test -s /var/lib/ninebrains-factory/secrets/vapid-private.jwk
check 'the factory has its GitHub App' in_env 'EMDASH_WS_SENTINEL_APP_ID=[0-9]+'
listening() { ss -Hltnp | awk -v "pid=pid=$factory_pid," 'index($0, pid) { print $4 }'; }
check 'the factory listens on 127.0.0.1:844 and nowhere else' is listening 127.0.0.1:844
gateway() { curl -s -o /dev/null -w '%{http_code}' -H "Host: $1" http://127.0.0.1:844/; }
gateway_host=$(sed -n 's/^EMDASH_WS_GATEWAY_HOST=//p' /etc/ninebrains/factory.env)
check 'the gateway answers for its own name' sh -c "echo $(gateway "$gateway_host") | grep -Eqx '200|404'"
check 'the gateway refuses another name' test "$(gateway evil.example)" = 403
desktops() {
  "$opt/current/node" --no-warnings -e 'const db = new (require("node:sqlite").DatabaseSync)(
    "/var/lib/ninebrains-factory/state/factory.db", { readOnly: true });
  for (const { data } of db.prepare("SELECT data FROM devices").all()) {
    const { device } = JSON.parse(data);
    if (device.revokedAt === null) console.log(device.role, device.id);
  }'
}
desktop_key=$(cat /etc/ninebrains/desktop-factory.pub)
first_desktop=/usr/local/lib/ninebrains/authorize-first-desktop.sh
check 'the desktop from host.env is authorized' test "$(desktops)" = "desktop $desktop_key"
check 'that is in the audit log' grep -rqF -e "$desktop_key" /var/log/ninebrains-audit
check 'authorizing it again is fine' "$first_desktop" "$desktop_key"
check 'a replayed seed with another key is refused' not "$first_desktop" "$(printf 'g%.0s' $(seq 43))"
check 'and only the first desktop is in' test "$(desktops)" = "desktop $desktop_key"
check 'state filesystem is nb-state' is 'findmnt -no LABEL /var/lib/ninebrains-state' nb-state
for dir in /var/lib/ninebrains-factory /var/lib/ninebrains-triage /var/log/ninebrains-audit; do
  check "$dir is on the state filesystem" is "findmnt -no LABEL $dir" nb-state
done
check 'factory is active' systemctl is-active --quiet ninebrains-factory
check 'triage waits for its token' not systemctl is-active --quiet ninebrains-triage
for unit in ninebrains-factory ninebrains-triage; do
  check "$unit: NoNewPrivileges" prop "$unit" NoNewPrivileges yes
  check "$unit: ProtectSystem=strict" prop "$unit" ProtectSystem strict
  check "$unit: ProtectHome" prop "$unit" ProtectHome yes
  check "$unit: PrivateTmp" prop "$unit" PrivateTmp yes
  check "$unit: only Unix and IP sockets" is "families $unit" 'AF_INET AF_INET6 AF_UNIX'
  check "$unit: restarts forever" prop "$unit" StartLimitIntervalUSec 0
done
check 'the pinned claude runs with only those sockets' systemd-run --wait --quiet -p User=nbtriage -p PrivateTmp=yes \
  -p 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6' -E HOME=/tmp -E DISABLE_AUTOUPDATER=1 "$opt/current/tools/bin/claude" --version
check 'factory OOMScoreAdjust' prop ninebrains-factory OOMScoreAdjust -900
check 'factory MemoryMax' prop ninebrains-factory MemoryMax 536870912
check 'dev slice is RAM minus 2 GB' prop "user-$(id -u dev).slice" MemoryMax 2147483648
check '4 GB swap file' is 'stat -c %s /swapfile' 4294967296
check 'swap is on' sh -c 'swapon --show=NAME --noheadings | grep -qx /swapfile'
check 'dev lingers' is 'loginctl show-user dev -p Linger --value' yes
check 'ufw is active' sh -c 'ufw status | grep -q "^Status: active"'
check 'tailnet status is written' sh -c \
  'jq -e ".at and (.backendState|type==\"string\") and has(\"tagged\") and has(\"keyExpired\") and has(\"serveMappingPresent\")" /var/lib/ninebrains-factory/state/tailnet-status.json'
check 'dev cannot run tailscale set' not as_dev tailscale set --hostname x
check 'the Tailscale key is gone' is "grep -rl tskey-auth- /root /var/lib/cloud /run/cloud-init /var/log /etc" ''
check 'user-data is deleted' test ! -e /var/lib/cloud/instance/user-data.txt
check 'the seed is not mounted' not findmnt -S LABEL=cidata
check 'dev cannot look inside /root' not as_dev ls /root
check 'dev cannot read the seed disk' not as_dev head -c 1 /dev/disk/by-label/cidata
check 'gate hook and one slot' sh -c 'grep -q claude-heavy-gate /home/dev/.claude/settings.json && [ "$(cat /home/dev/.ninebrains/gate-slots)" = 1 ]'

# The pinned hash refuses any other artifact.
tmp=$(mktemp -d)
mkdir -p "$tmp/mirror/9.9.9"
echo other >"$tmp/mirror/9.9.9/emdash-workspace-server-9.9.9-linux-x64.tar.gz"
mkdir -p /mnt/nb-check && mount -o ro /dev/disk/by-label/cidata /mnt/nb-check
pinned=$(sed -n "s/^SERVER_SHA256='\(.*\)'/\1/p" /mnt/nb-check/host.conf)
HOME=$tmp sh /mnt/nb-check/payloads/install.sh --base-url "file://$tmp/mirror" --version 9.9.9 \
  --sha256 "$pinned" >/dev/null 2>&1
check 'a different artifact is refused' test "$?" = 41
umount /mnt/nb-check

if systemd-run --wait --quiet -p MemoryDenyWriteExecute=yes "$opt/current/node" -e 'let n=0;for(let i=0;i<1e7;i++)n+=i' >/dev/null 2>&1; then
  echo 'note MemoryDenyWriteExecute: Node runs under it; the units can set it'
else
  echo 'note MemoryDenyWriteExecute: Node fails under it, so the units do not set it'
fi
exit "$rc"
