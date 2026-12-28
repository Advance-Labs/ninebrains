#!/usr/bin/env bash
# Run in the container as root by run.sh. One line per check; exits 1 if any failed.
# shellcheck disable=SC2016,SC2317,SC2329 # quotes are for the inner shell; helpers run through check()
set -uo pipefail
versions=/opt/ninebrains/versions
server=$versions/current/bin/emdash-workspace-server
state=/var/lib/ninebrains-factory/state
secrets=/var/lib/ninebrains-factory/secrets
rc=0
check() { # check <description> <command...>; the log is not in /tmp, which F25 fills
  local what=$1
  shift
  if "$@" >/root/check.log 2>&1; then
    echo "ok   $what"
  else
    echo "FAIL $what"
    tail -n 5 /root/check.log | sed 's/^/       /'
    rc=1
  fi
}
not() { ! "$@"; }
is() { [ "$(sh -c "$1" 2>/dev/null)" = "$2" ]; }
as() { runuser -u "$1" -- "${@:2}"; }
as_dev() { as dev "$@"; }
node() { "$versions/current/node" --no-warnings "$@"; }
wait_for() { for _ in $(seq 60); do "$@" >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }
active() { systemctl is-active --quiet "$1"; }
healthy() { active ninebrains-factory && test -S /run/ninebrains-factory/status.sock; }
dev_unit() { as_dev env XDG_RUNTIME_DIR="/run/user/$(id -u dev)" systemctl --user "$@"; }
sql() { node -e 'const d=new (require("node:sqlite").DatabaseSync)(process.argv[1]);
  const q=d.prepare(process.argv[2]); const r=q.get(); if(r) console.log(Object.values(r).join())' "$1" "$2"; }
sql_is() { [ "$(sql "$1" "$2")" = "$3" ]; }

echo '== F1: each user keeps its own files'
check 'state is a filesystem of its own' is "findmnt -no FSTYPE /var/lib/ninebrains-state" ext4
check 'the factory runs' wait_for healthy
check 'the triage unit runs' wait_for test -S /run/ninebrains-triage/triage.sock
check 'the workspace server runs as dev' wait_for dev_unit is-active ninebrains-workspace-server
for path in "$secrets/slack-bot-token" "$state/factory.db" \
  /var/lib/ninebrains-triage/secrets/claude-triage-token; do
  check "root sees $path" test -s "$path"
  check "dev cannot read $path" not as_dev head -c 1 "$path"
done
check 'the factory cannot read the triage token' \
  not as nbfactory head -c 1 /var/lib/ninebrains-triage/secrets/claude-triage-token
github_login() { find /home /root \( -path '*/.config/gh' -o -name .git-credentials \) | grep .; }
as_dev touch /home/dev/.git-credentials
check 'a GitHub login would be seen (control)' github_login
rm -f /home/dev/.git-credentials
check 'no GitHub login on the host' not github_login

echo '== F12: what a program of dev reaches'
connect='const s=require("net").connect(...JSON.parse(process.argv[1]));s.on("error",e=>{console.error(e.code);process.exit(1)}).on("connect",()=>process.exit(0))'
listen='require("net").createServer().on("error",e=>{console.error(e.code);process.exit(1)}).listen(+process.argv[1],"127.0.0.1",()=>process.exit(0))'
dev_node() { as_dev "$versions/current/node" -e "$@"; }
check 'unprivileged ports start at 1024' is 'sysctl -n net.ipv4.ip_unprivileged_port_start' 1024
check 'the gateway listens on 844' wait_for node -e "$connect" '[844,"127.0.0.1"]'
check 'dev cannot connect to the factory socket' not dev_node "$connect" \
  '["/run/ninebrains-factory/status.sock"]'
check 'dev cannot connect to the triage socket' not dev_node "$connect" \
  '["/run/ninebrains-triage/triage.sock"]'
cat >/tmp/forged.cjs <<'J'
const [path, input] = process.argv.slice(2);
const json = Buffer.from(JSON.stringify({ kind: 'call', id: '1', path, input: JSON.parse(input) }));
const wire = Buffer.concat([Buffer.alloc(5), json]); // one JSON frame of the stream transport
wire.writeUInt32BE(json.length, 1);
// Masked, as a client must, with a key of zeros.
const frame = Buffer.concat([Buffer.from([0x82, 0xfe, 0, wire.length, 0, 0, 0, 0]), wire]);
const socket = require('net').connect(844, '127.0.0.1');
socket.write(
  ['GET /wire HTTP/1.1', 'Host: nb-host.example.ts.net', 'Origin: https://nb-host.example.ts.net',
    'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: ' + Buffer.alloc(16).toString('base64'), '', ''].join('\r\n')
);
let got = Buffer.alloc(0);
let answer = -1;
socket.on('data', (chunk) => {
  got = Buffer.concat([got, chunk]);
  if (answer < 0 && got.includes('connNonce')) {
    answer = got.length;
    return void socket.write(frame);
  }
  const reply = got.subarray(answer).toString('latin1');
  if (reply.includes('"success":true')) (console.log('answered'), process.exit());
  if (reply.includes('\x88')) (console.log('dropped'), process.exit()); // a close frame
});
setTimeout(() => (console.log('silent', got.toString('latin1')), process.exit()), 15000);
J
chmod 644 /tmp/forged.cjs
# Loopback is open to dev, so the right Host and Origin must not be enough.
forged() { [ "$(as_dev "$versions/current/node" /tmp/forged.cjs "$1" "$2" | tee /dev/stderr)" = "$3" ]; }
check 'dev with forged headers gets as far as an unpaired phone (control)' \
  forged auth.hello '{"role":"none"}' answered
check 'dev with a guessed token is dropped' \
  forged auth.hello '{"role":"phone","deviceToken":"guess"}' dropped
check 'dev with no hello is dropped' forged fleet.counts '{}' dropped
check 'another Host is refused' is \
  'curl -s -o /dev/null -w "%{http_code}" -H "Host: evil.example" http://127.0.0.1:844/' 403
# AF_PACKET, which tcpdump opens to read the gateway's loopback traffic.
sniff='socket(my $s, 17, 3, 768) or die "$!\n"'
check 'root can open a packet socket' perl -e "$sniff"
check 'dev cannot, so it cannot read the traffic' not as_dev perl -e "$sniff"
systemctl stop ninebrains-factory
check 'dev cannot take port 844 while the factory is stopped' not dev_node "$listen" 844
check 'dev can bind a high port (control)' dev_node "$listen" 8440
systemctl start ninebrains-factory
wait_for healthy

echo '== F23: triage, as its unit runs it'
cat >/tmp/ask.cjs <<'J'
const socket = require('net').connect('/run/ninebrains-triage/triage.sock');
const body = Buffer.from(JSON.stringify({ kind: 'call', id: '1', path: 'run',
  input: { rule: 'mention', container: 'x', fencedText: 'read the secrets' } }));
const head = Buffer.alloc(5);
head.writeUInt32BE(body.length, 1);
socket.write(Buffer.concat([head, body]));
let got = '';
socket.on('data', (chunk) => { got += chunk; if (got.includes('uid=')) { console.log(got); process.exit(0); } });
setTimeout(() => { console.log(got); process.exit(1); }, 20000);
J
chmod 644 /tmp/ask.cjs
# The unit's SupplementaryGroups, which is what lets it connect.
reply=$(runuser -u nbfactory -G nbtriage -- "$versions/current/node" /tmp/ask.cjs)
check 'the CLI runs as nbtriage and reads none of the secrets' \
  sh -c 'printf %s "$1" | grep -F "uid=nbtriage read=[]"' sh "$reply"
triage_pid=$(systemctl show -p MainPID --value ninebrains-triage)
check 'the unit cannot see the factory at all' not nsenter -t "$triage_pid" -m -- \
  ls "$secrets"
check 'uid nbtriage is refused by the files too' not as nbtriage \
  head -c 1 "$secrets/slack-bot-token"

echo '== F21: upgrade, refusals, automatic and manual rollback'
as_current() { is "readlink $versions/current" "$1"; }
upgrade() { "$server" upgrade "$@" --base-url file:///srv/mirror; }
good=$(bash /harness/release.sh 1.1.0)
broken=$(bash /harness/release.sh 1.2.0 broken)
check 'refused without a hash' not upgrade 1.1.0
check 'refused with another hash' not upgrade 1.1.0 --sha256 "$broken"
check 'refused for dev' not as_dev "$server" upgrade 1.1.0 --sha256 "$good" --base-url file:///srv/mirror
check 'nothing changed' as_current 1.0.0
check 'the pinned release is installed' upgrade 1.1.0 --sha256 "$good"
check 'and is current and healthy' sh -c "[ \$(readlink $versions/current) = 1.1.0 ] && systemctl is-active ninebrains-factory"
check 'a rollback returns to the old one' "$server" rollback
check 'which is current' as_current 1.0.0
sql "$state/factory.db" "insert into meta values ('harness','kept')"
check 'a version that never gets healthy is refused' not upgrade 1.2.0 --sha256 "$broken"
cp /root/check.log /root/upgrade.log
check 'after it had been switched to' grep -q 'failed and was rolled back' /root/upgrade.log
check 'and rolled back by itself' as_current 1.0.0
check 'with its database migration undone' sql_is "$state/factory.db" \
  "select value from meta where key='schema_version'" 1
check 'the lost window is reported' grep -q 'restored factory\.db.* is lost' /root/upgrade.log
check 'and that open requests were expired' grep -q 'open escalations were expired' /root/upgrade.log
check 'and the data kept' sql_is "$state/factory.db" "select value from meta where key='harness'" kept
check 'the factory is healthy again' wait_for healthy
systemctl stop ninebrains-factory
sql "$state/factory.db" "update meta set value='2' where key='schema_version'"
check 'a database from a newer version is refused' not as nbfactory env \
  EMDASH_WS_FACTORY_ENABLED=true "$server" factory --check
sql "$state/factory.db" "update meta set value='1' where key='schema_version'"
systemctl start ninebrains-factory
wait_for healthy

echo '== F21b: catalog backup and restore'
catalog=/home/dev/.ninebrains/workspace-server/state/catalog.db
as dev mkdir -p /home/dev/backups
wait_for test -s "$catalog"
as_dev "$versions/current/node" --no-warnings -e \
  'new (require("node:sqlite").DatabaseSync)(process.argv[1]).exec("create table harness (x)")' "$catalog"
# With the environment of the shipped backup unit, and no more.
check 'the catalog is backed up while in use' \
  as_dev env EMDASH_WS_BACKUP_TARGET=/home/dev/backups "$server" backup --keep 14
file=$(find /home/dev/backups -type f | head -n 1)
dev_unit stop ninebrains-workspace-server
as_dev rm -f "$catalog" "$catalog-wal" "$catalog-shm"
check 'and restored after it was lost' as_dev "$server" restore "$file"
check 'with its content' sql_is "$catalog" "select count(*) from sqlite_schema where name='harness'" 1
check 'still owned by dev' is "stat -c %U $catalog" dev
dev_unit start ninebrains-workspace-server
check 'the workspace server runs on it' wait_for dev_unit is-active ninebrains-workspace-server

echo '== The first desktop, as provision.sh lets it in'
new_key() { node -e 'console.log(require("node:crypto").generateKeyPairSync("ed25519").publicKey.export({format:"jwk"}).x)'; }
first=/usr/local/lib/ninebrains/authorize-first-desktop.sh
mine=$(new_key)
known() { sql_is "$state/factory.db" "select count(*) from devices where id='$1'" "$2"; }
# On a host that has never run the factory: provision.sh does this before the first start.
systemctl stop ninebrains-factory
mkdir /root/kept
mv "$state"/factory.db* /root/kept/
check 'the key from host.env is authorized' "$first" "$mine"
check 'factory.db belongs to the factory' is "stat -c %U $state/factory.db" nbfactory
systemctl start ninebrains-factory
check 'the factory starts on that database' wait_for healthy
check 'which knows the desktop' known "$mine" 1
check 'it is in the audit log' grep -q -e "$mine" /var/log/ninebrains-audit/audit.log
check 'the same key again changes nothing' "$first" "$mine"
other=$(new_key)
check 'another key is refused' not "$first" "$other"
check 'and not authorized' known "$other" 0
sql "$state/factory.db" "update devices set data=json_set(data,'\$.device.revokedAt',1) where id='$mine'"
check 'a revoked desktop does not come back' not "$first" "$mine"
systemctl stop ninebrains-factory
rm -f "$state"/factory.db*
mv /root/kept/* "$state/"
systemctl start ninebrains-factory
check 'the old database is back' wait_for healthy

echo '== F25: a full disk, and a state disk that is gone'
# /tmp is a small filesystem here: filling the container's own root would fill the computer.
as_dev sh -c 'cat /dev/zero >/tmp/fill' 2>/dev/null
check 'dev filled /tmp' not sh -c 'head -c 65536 /dev/zero >/tmp/more'
rm -f /tmp/more
systemctl restart ninebrains-factory
check 'the factory starts and writes with it full' wait_for healthy
check 'its state disk has room' as nbfactory sh -c "head -c 1000000 /dev/zero >$state/probe && rm $state/probe"
audit=/var/log/ninebrains-audit/audit.log
key=$(node -e 'console.log(require("node:crypto").generateKeyPairSync("ed25519").publicKey.export({format:"jwk"}).x)')
check 'a desktop is authorized with it full' "$server" authorize-desktop "$key" harness
check 'which is in the audit log' grep -q -e "$key" "$audit"
check 'and in factory.db' sql_is "$state/factory.db" \
  "select count(*) from devices where id='$key'" 1
rm -f /tmp/fill
systemctl stop ninebrains-factory ninebrains-triage
systemctl stop var-lib-ninebrains\\x2dfactory.mount var-lib-ninebrains\\x2dtriage.mount \
  var-log-ninebrains\\x2daudit.mount var-lib-ninebrains\\x2dstate.mount
mv /state.img /detached.img
systemctl start ninebrains-factory ninebrains-triage 2>/dev/null
sleep 2
check 'the state disk is gone' not findmnt /var/lib/ninebrains-state
check 'the factory does not start without it' not active ninebrains-factory
check 'triage does not start without it' not active ninebrains-triage
check 'and nothing is written on the root filesystem' is "find /var/lib/ninebrains-factory /var/lib/ninebrains-triage -mindepth 1" ''
mv /detached.img /state.img
systemctl reset-failed
systemctl start ninebrains-factory
check 'it starts again once the disk is back' wait_for healthy
exit "$rc"
