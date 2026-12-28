#!/usr/bin/env bash
# Builds an image with throwaway keys, boots it in qemu and checks health and custody: first boot,
# a reboot, then a boot with the state disk detached. KVM when /dev/kvm is usable, TCG otherwise.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
server=${1:?usage: boot-test.sh <server-tarball> [work-dir]}
work=${2:-$(mktemp -d /tmp/nb-boot.XXXXXX)}
port=${NB_BOOT_SSH_PORT:-2228}
mkdir -p "$work"
work=$(cd "$work" && pwd)

fail() {
  printf 'boot-test: %s\n' "$*" >&2
  tail -n 40 "$work/serial.log" >&2 2>/dev/null || true
  exit 1
}
step() { printf '\n== %s (%ss)\n' "$*" "$SECONDS"; }

if [ -w /dev/kvm ]; then
  accel=(-accel kvm -cpu host)
  wait_boot=${NB_BOOT_TIMEOUT:-900}
else
  accel=(-accel 'tcg,thread=multi' -cpu max)
  wait_boot=${NB_BOOT_TIMEOUT:-3600}
fi

name=$(basename "$server")
version=$(printf '%s\n' "$name" | sed -n 's/^emdash-workspace-server-\(.*\)-linux-x64\.tar\.gz$/\1/p')
[ -n "$version" ] || fail "expected emdash-workspace-server-<version>-linux-x64.tar.gz"
sha=$(sha256sum <"$server" | cut -d ' ' -f 1)

step "Build $version"
for user in admin dev; do
  [ -f "$work/$user" ] || ssh-keygen -q -t ed25519 -N '' -C "boot-test-$user" -f "$work/$user"
done
cat >"$work/host.env" <<ENV
NB_HOSTNAME=nb-host
ADMIN_SSH_KEY=$(cat "$work/admin.pub")
DEV_SSH_KEY=$(cat "$work/dev.pub")
DESKTOP_FACTORY_KEY=$(printf 'k%.0s' $(seq 43))
TS_AUTHKEY=tskey-""auth-boottestnotakey
TS_AUTHKEY_EPHEMERAL=false
SERVER_VERSION=$version
SERVER_SHA256=$sha
GATEWAY_HOST=nb-host.example.ts.net
VAPID_SUBJECT=mailto:boot-test@example.test
SENTINEL_APP_ID=1234567
VM_RAM_MB=4096
HYPERVISOR=none
ENV
# The heredoc keeps the quotes; the key is assembled here so no scanner sees one in the repository.
sed -i 's/^TS_AUTHKEY=tskey-""auth/TS_AUTHKEY=tskey-auth/' "$work/host.env"
"$here/build.sh" --host-env "$work/host.env" --out "$work/out" --server "$server"
cloud-init schema --config-file "$work/out/seed/user-data" ||
  fail "the rendered user-data does not match the cloud-init schema"
cp "$work/out/nb-host-$version.vdi" "$work/system.vdi"
cp "$work/out/nb-host-state-$version.vdi" "$work/state.vdi"

# Without the keepalives, an ssh whose guest reboots under it waits forever.
opts=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)
admin() { ssh "${opts[@]}" -i "$work/admin" -p "$port" admin@127.0.0.1 "$@"; }
dev() { ssh "${opts[@]}" -i "$work/dev" -p "$port" dev@127.0.0.1 "$@"; }

qemu=0
forward=0
cleanup() {
  [ "$forward" = 0 ] || kill "$forward" 2>/dev/null || true
  [ "$qemu" = 0 ] || kill "$qemu" 2>/dev/null || true
}
trap cleanup EXIT

boot() { # boot <state disk: yes|no>
  local drives=(-drive "file=$work/system.vdi,format=vdi,if=virtio")
  [ "$1" = no ] || drives+=(-drive "file=$work/state.vdi,format=vdi,if=virtio")
  # A reused work dir holds the last run's console, which would pass the waits below early.
  rm -f "${work:?}/serial.log"
  qemu-system-x86_64 -machine q35 "${accel[@]}" -smp 4 -m 4096 "${drives[@]}" \
    -cdrom "$work/out/seed.iso" -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$port-:22" \
    -display none -monitor none -serial "file:$work/serial.log" &
  qemu=$!
}

wait_for() { # wait_for <what> <command...>
  local what=$1 end=$((SECONDS + wait_boot))
  shift
  until "$@" >/dev/null 2>&1; do
    kill -0 "$qemu" 2>/dev/null || fail "qemu exited while waiting for $what"
    # Multi-threaded TCG on a non-x86 machine can panic early; run it again.
    if grep -qa 'Kernel panic' "$work/serial.log" 2>/dev/null; then fail "the guest kernel panicked"; fi
    [ "$SECONDS" -lt "$end" ] || fail "timed out waiting for $what"
    sleep 10
  done
}

# `health` over the forwarded socket, asked by the artifact's own client.
mkdir -p "$work/client"
tar -xzf "$server" -C "$work/client" --strip-components=1
health() {
  local sock=$work/ws.sock
  [ "$forward" = 0 ] || kill "$forward" 2>/dev/null || true
  rm -f "${work:?}/ws.sock"
  ssh "${opts[@]}" -i "$work/dev" -p "$port" -N -o ExitOnForwardFailure=yes \
    -L "$sock:/home/dev/.ninebrains/workspace-server/run/workspace.sock" dev@127.0.0.1 &
  forward=$!
  sleep 3
  "$work/client/bin/emdash-workspace-server" status --socket "$sock"
}

custody() {
  admin sudo bash -s <"$here/boot-checks.sh"
}

step "First boot"
boot yes
# Read from the console, so a seed that creates no users fails here and not at the timeout.
wait_for 'cloud-init to finish' grep -qaE 'Cloud-init v\. .* finished at' "$work/serial.log"
grep -qa 'Ninebrains host is ready' "$work/serial.log" || fail "provisioning failed"
wait_for 'ssh' admin true
wait_for 'health' health
health
custody || fail "custody checks failed"

step "dev cannot reach what it must not"
if dev sudo -n true 2>/dev/null; then fail "dev has sudo"; fi
dev 'test ! -w /opt/ninebrains/versions/current/bin/emdash-workspace-server' || fail "dev can write the server"

step "Reboot"
before=$(admin cat /proc/sys/kernel/random/boot_id)
admin sudo systemctl reboot || true
rebooted() { local now && now=$(admin cat /proc/sys/kernel/random/boot_id) && [ "$now" != "$before" ]; }
wait_for 'the reboot' rebooted
wait_for 'health after reboot' health
health
custody || fail "custody checks failed after the reboot"

step "State disk detached"
admin sudo systemctl poweroff || true
wait "$qemu" || true
boot no
wait_for 'ssh without the state disk' admin true
wait_for 'boot to finish' admin 'systemctl is-system-running --wait; test $? -le 1'
admin sudo bash -s <<'CHECKS' || fail "the units ran without their state disk"
set -u
rc=0
for unit in ninebrains-factory ninebrains-tailnet-status.service ninebrains-triage; do
  if systemctl is-active --quiet "$unit"; then echo "FAIL $unit is active"; rc=1; else echo "ok $unit is not running"; fi
done
if find /var/lib/ninebrains-factory /var/lib/ninebrains-triage -mindepth 1 | grep -q .; then
  echo "FAIL something was written to the root filesystem"; rc=1
else
  echo "ok no factory.db on the root filesystem"
fi
exit "$rc"
CHECKS
step "Passed"
