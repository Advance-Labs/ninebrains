#!/usr/bin/env bash
# Builds the Ninebrains host image: a system VDI, a state VDI, seed.iso and SHA256SUMS.
# Needs qemu-img, xorriso, mke2fs, curl, sha256sum (see Dockerfile). Docs: ../docs/host-image.md
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
releases=https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server
ubuntu_lock=${NB_UBUNTU_LOCK:-$here/ubuntu.lock}
versions_lock=${NB_VERSIONS_LOCK:-$here/versions.lock}
host_env='' out=$here/out server='' mobile='' render_only=0

fail() {
  printf 'build.sh: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: build.sh --host-env <file> [--out <dir>] [--server <tarball>] [--mobile <dir>] [--render-only]

Payloads are kept in <out>/payloads and reused when their hash matches, so a rebuild runs offline.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host-env | --out | --server | --mobile)
      [ -n "${2-}" ] || fail "$1 requires a value"
      case "$1" in
        --host-env) host_env=$2 ;;
        --out) out=$2 ;;
        --server) server=$2 ;;
        --mobile) mobile=$2 ;;
      esac
      shift 2
      ;;
    --render-only) render_only=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; fail "unknown option '$1'" ;;
  esac
done
[ -n "$host_env" ] && [ -f "$host_env" ] || fail "--host-env <file> is required"

# ---- host.env: an allowlist of keys, each with its own shape; nothing is ever evaluated.
# shellcheck disable=SC2034 # set here, read through ${!name}
NB_HOSTNAME='' ADMIN_SSH_KEY='' DEV_SSH_KEY='' DESKTOP_FACTORY_KEY='' TS_AUTHKEY=''
# shellcheck disable=SC2034
TS_AUTHKEY_EPHEMERAL='' SERVER_VERSION='' SERVER_SHA256='' GATEWAY_HOST='' VM_RAM_MB=''
# shellcheck disable=SC2034
HYPERVISOR='' GATEWAY_LISTEN='' VAPID_SUBJECT='' SENTINEL_APP_ID=''
ssh_key='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+( [A-Za-z0-9@._ -]+)?$'

while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  case "$line" in '' | '#'*) continue ;; esac
  key=${line%%=*}
  value=${line#*=}
  case "$key" in
    NB_HOSTNAME | ADMIN_SSH_KEY | DEV_SSH_KEY | DESKTOP_FACTORY_KEY | TS_AUTHKEY | \
      TS_AUTHKEY_EPHEMERAL | SERVER_VERSION | SERVER_SHA256 | GATEWAY_HOST | VM_RAM_MB | HYPERVISOR | \
      GATEWAY_LISTEN | VAPID_SUBJECT | SENTINEL_APP_ID) ;;
    *) fail "host.env: unknown key '$key'" ;;
  esac
  secret='PRIVATE KEY|ghp_|gho_|ghs_|github_pat_|sk-ant-|sk-proj-|xox[abprs]-'
  [ "$key" = TS_AUTHKEY ] || secret="$secret|tskey-"
  if printf '%s\n' "$value" | grep -Eq -- "$secret"; then
    fail "host.env: $key looks like a private key or token; only the one-off Tailscale key belongs here"
  fi
  printf -v "$key" '%s' "$value"
done <"$host_env"

check() {
  printf '%s\n' "${!1}" | grep -Eq -- "$2" || fail "host.env: $1 is missing or invalid"
}
[ "$TS_AUTHKEY_EPHEMERAL" = false ] ||
  fail "host.env: declare TS_AUTHKEY_EPHEMERAL=false (a single-use, non-ephemeral, tagged key)"
check NB_HOSTNAME '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
check ADMIN_SSH_KEY "$ssh_key"
check DEV_SSH_KEY "$ssh_key"
# 32 bytes in base64url: the last character carries only 4 bits, as `authorize-desktop` insists.
[ -z "$DESKTOP_FACTORY_KEY" ] || check DESKTOP_FACTORY_KEY '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
[ -z "$TS_AUTHKEY" ] || check TS_AUTHKEY '^tskey-auth-[A-Za-z0-9-]+$'
check SERVER_VERSION '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$'
check SERVER_SHA256 '^[0-9a-f]{64}$'
# The gateway compares the Host header with this exactly; browsers send it in lower case.
check GATEWAY_HOST '^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$'
# Only what `tailscale serve` can publish and `dev` cannot take: a port below 1024 on loopback, or a
# socket in the factory's own directory. Never an address on the network.
: "${GATEWAY_LISTEN:=127.0.0.1:844}"
check GATEWAY_LISTEN '^(127\.0\.0\.1:844|/run/ninebrains-factory/gateway\.sock)$'
[ -z "$VAPID_SUBJECT" ] ||
  check VAPID_SUBJECT '^mailto:[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
[ -z "$SENTINEL_APP_ID" ] || check SENTINEL_APP_ID '^[1-9][0-9]{0,15}$'
check VM_RAM_MB '^[0-9]{4,6}$'
[ "$VM_RAM_MB" -ge 4096 ] || fail "host.env: VM_RAM_MB must be at least 4096"
check HYPERVISOR '^(virtualbox|none)$'
[ -n "$DESKTOP_FACTORY_KEY" ] ||
  echo 'note: DESKTOP_FACTORY_KEY is empty: run authorize-desktop on the host before a desktop can use it'
[ -n "$VAPID_SUBJECT" ] || echo 'note: VAPID_SUBJECT is empty: the host sends no notifications'
[ -n "$SENTINEL_APP_ID" ] || echo 'note: SENTINEL_APP_ID is empty: the monitor cannot read GitHub'

# ---- seed: holds the Tailscale key, so everything written from here on is private to the builder
umask 077
mkdir -p "$out"
out=$(cd "$out" && pwd)
[ "$out" != / ] || fail "--out must not be the filesystem root"
seed=${out:?}/seed
rm -rf "${out:?}/seed"
mkdir -p "$seed"
data=$(cat "$here/seed/user-data.tmpl")
for name in NB_HOSTNAME ADMIN_SSH_KEY DEV_SSH_KEY TS_AUTHKEY; do
  data=${data//@$name@/${!name}}
done
printf '%s\n' "$data" >"$seed/user-data"
printf 'instance-id: %s-%s\nlocal-hostname: %s\n' "$NB_HOSTNAME" "$SERVER_VERSION" "$NB_HOSTNAME" \
  >"$seed/meta-data"
for name in NB_HOSTNAME SERVER_VERSION SERVER_SHA256 GATEWAY_HOST GATEWAY_LISTEN VAPID_SUBJECT \
  SENTINEL_APP_ID VM_RAM_MB HYPERVISOR DESKTOP_FACTORY_KEY; do
  printf "%s='%s'\n" "$name" "${!name}"
done >"$seed/host.conf"
if [ "$render_only" = 1 ]; then exit 0; fi

# ---- payloads: every byte that goes into the image is checked against a pin
for tool in qemu-img xorriso mke2fs curl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done
payloads=$out/payloads
mkdir -p "$payloads"

sha_of() { sha256sum <"$1" | cut -d ' ' -f 1; }

# fetch <name> <url> <sha256> <file>
fetch() {
  if [ -f "$payloads/$4" ] && [ "$(sha_of "$payloads/$4")" = "$3" ]; then return 0; fi
  printf 'fetching %s\n' "$2"
  # A rejected download stays as .part, which nothing reads; the next run overwrites it.
  curl -fsSL --proto '=https,file' --proto-redir '=https' -o "$payloads/$4.part" "$2"
  [ "$(sha_of "$payloads/$4.part")" = "$3" ] || fail "SHA-256 mismatch for $1"
  mv "$payloads/$4.part" "$payloads/$4"
}

files=()
while read -r name version url sha <&3; do
  case "$name" in '' | '#'*) continue ;; esac
  case "$name" in
    node) file=node.tar.xz ;;
    claude) file=claude ;;
    codex) file=codex.tar.gz ;;
    tailscale-key) file=tailscale.gpg ;;
    gh-key) file=gh.gpg ;;
    *) fail "versions.lock: unknown payload '$name' ($version)" ;;
  esac
  fetch "$name" "$url" "$sha" "$file"
  files+=("$payloads/$file")
done 3<"$versions_lock"

artifact=emdash-workspace-server-$SERVER_VERSION-linux-x64.tar.gz
if [ -n "$server" ]; then
  [ "$(sha_of "$server")" = "$SERVER_SHA256" ] || fail "SHA-256 mismatch for the server artifact"
  [ "$server" -ef "$payloads/$artifact" ] || cp "$server" "$payloads/$artifact"
else
  fetch 'the server artifact' "$releases/$SERVER_VERSION/$artifact" "$SERVER_SHA256" "$artifact"
fi

# shellcheck source=/dev/null
. "$ubuntu_lock"
fetch 'the Ubuntu image' "$UBUNTU_URL" "$UBUNTU_SHA256" ubuntu.img

# ---- seed.iso: user-data plus everything provision.sh installs
iso=${out:?}/iso
rm -rf "${out:?}/iso"
mkdir -p "$iso/payloads"
cp "$seed"/* "$here/provision.sh" "$iso/"
cp -R "$here/rootfs" "$here/units" "$iso/"
cp "$here/../../../tooling/scripts/gated.mjs" "$here/../../../tooling/scripts/gate-slots.mjs" \
  "$iso/rootfs/usr/local/lib/ninebrains/gate/"
cp "${files[@]}" "$payloads/$artifact" "$here/../install.sh" "$iso/payloads/"
cp "$versions_lock" "$iso/payloads/versions.lock"
if [ -n "$mobile" ]; then cp -R "$mobile" "$iso/payloads/mobile"; fi
# Removed first: writing over an old file would keep its old mode.
rm -f "${out:?}/seed.iso"
xorriso -as mkisofs -quiet -V cidata -J -r -o "$out/seed.iso" "$iso"
rm -rf "${out:?}/iso"

# ---- disks
system=nb-host-$SERVER_VERSION.vdi
state=nb-host-state-$SERVER_VERSION.vdi
rm -f "${out:?}/$system" "${out:?}/$state" "${out:?}/system.qcow2" "${out:?}/state.raw"
cp "$payloads/ubuntu.img" "$out/system.qcow2"
qemu-img resize -q "$out/system.qcow2" 200G
qemu-img convert -O vdi "$out/system.qcow2" "$out/$system"
# ponytail: formatted here, not on first boot, so the guest never has to guess which disk is blank.
truncate -s 4G "$out/state.raw"
mke2fs -q -F -t ext4 -L nb-state "$out/state.raw"
qemu-img convert -O vdi "$out/state.raw" "$out/$state"
rm -f "${out:?}/system.qcow2" "${out:?}/state.raw"

cd "$out"
sha256sum "$system" "$state" seed.iso >SHA256SUMS
ls -l "$system" "$state" seed.iso
cat SHA256SUMS
