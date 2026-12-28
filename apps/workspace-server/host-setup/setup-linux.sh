#!/bin/sh
# Sets up this Linux machine (or WSL distro) as an always-on Ninebrains host. Safe to run again.
# Guide: docs/zephyr-host.md
set -eu

base_url=https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server
version=
sha256_pin=
tarball=
dry_run=0

usage() {
  cat <<'EOF'
Usage: setup-linux.sh (--version <version> [--sha256 <hash>] | --tarball <file>) [--base-url <url>]
                      [--dry-run]

  --version   Install a published workspace-server version.
  --sha256    Accept the published artifact only with this SHA-256, instead of the release's own
              checksum file. The installer then comes from this checkout, not from the release.
  --tarball   Install a local emdash-workspace-server-<version>-linux-<arch>.tar.gz.
              Checked against <file>.sha256 when that exists.
  --base-url  Download from another mirror: https://... or file:///...
  --dry-run   Print every change without making it.
EOF
}

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
fail() {
  printf 'setup-linux: %s\n' "$*" >&2
  exit 1
}

run() {
  if [ "$dry_run" = 1 ]; then
    printf 'would run: %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version | --sha256 | --tarball | --base-url)
      [ -n "${2-}" ] || fail "$1 requires a value"
      case "$1" in
        --version) version=$2 ;;
        --sha256) sha256_pin=$2 ;;
        --tarball) tarball=$2 ;;
        --base-url) base_url=${2%/} ;;
      esac
      shift 2
      ;;
    --dry-run) dry_run=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; fail "unknown option '$1'" ;;
  esac
done

if [ -n "$version" ] && [ -n "$tarball" ]; then fail "use --version or --tarball, not both"; fi
if [ -z "$version" ] && [ -z "$tarball" ]; then usage >&2; fail "--version or --tarball is required"; fi
if [ -n "$sha256_pin" ]; then
  [ -z "$tarball" ] || fail "--sha256 goes with --version"
  printf '%s\n' "$sha256_pin" | grep -Eq '^[0-9a-f]{64}$' || fail "invalid --sha256"
fi
# Without --sha256, install.sh and its checksums come from here, so nobody on the network may be able to change them.
case "$base_url" in
  https://?* | file:///*) ;;
  *) fail "--base-url must start with https:// or file:///" ;;
esac
[ "$(uname -s)" = Linux ] || fail "run this on the Linux host or inside the WSL distro"
[ "$(id -u)" != 0 ] || fail "run this as the user that will own the sessions, not root or sudo"

user=$(id -un)
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
launcher=$HOME/.ninebrains/workspace-server/current/bin/emdash-workspace-server
: "${XDG_RUNTIME_DIR:=/run/user/$(id -u)}"
export XDG_RUNTIME_DIR

if [ -n "$tarball" ]; then
  [ -f "$tarball" ] || fail "no such file: $tarball"
  name=$(basename -- "$tarball")
  version=$(printf '%s\n' "$name" |
    sed -n 's/^emdash-workspace-server-\(.*\)-linux-\(x64\|arm64\)\.tar\.gz$/\1/p')
  [ -n "$version" ] || fail "expected emdash-workspace-server-<version>-linux-<arch>.tar.gz, got $name"
fi
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$' ||
  fail "invalid version '$version'"

step "systemd"
if [ ! -d /run/systemd/system ]; then
  say "systemd is not running. Add this to /etc/wsl.conf:"
  say "  [boot]"
  say "  systemd=true"
  say "then run 'wsl --terminate ${WSL_DISTRO_NAME:-<distro>}' on Windows and start this again."
  exit 1
fi
systemctl --user show --property=Version >/dev/null 2>&1 ||
  fail "systemd runs, but not the user manager for $user. Check: systemctl status user@$(id -u)"
say "ok"
if [ -z "${WSL_DISTRO_NAME-}" ]; then
  warn "this does not look like WSL; continuing"
elif command -v wslinfo >/dev/null 2>&1 && [ "$(wslinfo --networking-mode 2>/dev/null)" = mirrored ]; then
  warn "WSL uses mirrored networking, so sshd here and on Windows compete for port 22"
fi

step "Packages"
missing=
for package in tmux openssh-server curl ca-certificates; do
  dpkg-query -W -f '${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx installed ||
    missing="$missing $package"
done
if [ -n "$missing" ]; then
  command -v apt-get >/dev/null 2>&1 || fail "install these with your package manager:$missing"
  run sudo apt-get update
  # shellcheck disable=SC2086 # a list of fixed package names
  run sudo apt-get install -y $missing
else
  say "ok"
fi
# Ubuntu 24.04 listens through ssh.socket; older releases through ssh.service.
if ! systemctl is-active --quiet ssh.socket && ! systemctl is-active --quiet ssh.service; then
  run sudo systemctl enable --now ssh
fi
# The desktop reaches the server's Unix socket through sshd, and each of these settings blocks that.
blocked=$(grep -EisH '^[[:space:]]*(AllowTcpForwarding[[:space:]]+(no|remote)|AllowStreamLocalForwarding[[:space:]]+(no|remote)|DisableForwarding[[:space:]]+yes)' \
  "${SSHD_CONFIG_DIR:-/etc/ssh}/sshd_config" "${SSHD_CONFIG_DIR:-/etc/ssh}"/sshd_config.d/*.conf 2>/dev/null || true)
if [ -n "$blocked" ]; then
  warn "sshd blocks forwarding, so Ninebrains could sign in but not reach its server. Remove:"
  say "$blocked" >&2
fi

step "Workspace server $version"
if [ -d "$HOME/.ninebrains/workspace-server/versions/$version" ]; then
  say "$version is already installed. A rebuilt archive needs a new version to take effect."
fi
work=
cleanup() { [ -z "$work" ] || rm -rf -- "$work"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
[ "$dry_run" = 1 ] || work=$(mktemp -d /tmp/ninebrains-setup.XXXXXX)

# A hash given here is worth nothing if the script that checks it comes from the release.
if [ -n "$tarball$sha256_pin" ]; then
  install_script=$script_dir/../install.sh
  [ -f "$install_script" ] || fail "install.sh is missing; run this script from a Ninebrains checkout"
fi
if [ -n "$tarball" ]; then
  sha256=$(sha256sum < "$tarball" | cut -d ' ' -f 1)
  if [ -f "$tarball.sha256" ]; then
    [ "$(cut -d ' ' -f 1 < "$tarball.sha256")" = "$sha256" ] || fail "$tarball does not match its .sha256"
    say "checksum ok"
  else
    warn "no $name.sha256 next to the archive; using it as is"
  fi
  # install.sh only downloads, so give it a one-version mirror.
  mirror=${work:-/tmp/ninebrains-setup}
  run mkdir -p "$mirror/$version"
  run cp -- "$tarball" "$mirror/$version/$name"
  run sh "$install_script" --base-url "file://$mirror" --version "$version" --sha256 "$sha256"
elif [ -n "$sha256_pin" ]; then
  run sh "$install_script" --base-url "$base_url" --version "$version" --sha256 "$sha256_pin"
else
  # The same script the desktop would run for this version.
  install_script=${work:-/tmp/ninebrains-setup}/install.sh
  run curl -fsSL --proto '=https,file' --proto-redir '=https' --output "$install_script" "$base_url/$version/install.sh"
  run sh "$install_script" --base-url "$base_url" --version "$version"
fi

step "Service"
if [ "$(loginctl show-user "$user" --property=Linger --value 2>/dev/null)" != yes ]; then
  run sudo loginctl enable-linger "$user"
fi
run "$launcher" service install
run "$launcher" service status

mark() {
  if eval "$1" >/dev/null 2>&1; then box='[x]'; else box='[ ]'; fi
  printf '%s %s\n' "$box" "$2"
}

step "Left for you"
mark 'command -v tailscale' 'Install Tailscale here:  curl -fsSL https://tailscale.com/install.sh | sh'
mark 'tailscale status' "Join the tailnet:        sudo tailscale up --hostname <name>-wsl"
say  '[ ] In the Tailscale admin console, turn off key expiry for this machine.'
# shellcheck disable=SC2016 # mark() evaluates it
mark '[ -s "$HOME/.ssh/authorized_keys" ]' 'Add the public key of each computer to ~/.ssh/authorized_keys'
mark 'git config --global user.email' 'Set git user.name and user.email'
mark 'gh auth status' 'Sign in to GitHub:       gh auth login'
mark 'command -v claude' 'Install Claude Code, then run: claude  (and sign in)'
mark 'command -v codex' 'Install Codex, then run: codex login'
say  '[ ] Clone repositories under your Linux home, not /mnt/c.'
say  '[ ] On Windows, as administrator: setup-windows.ps1 -Distro <this distro>'
say  '[ ] In Ninebrains, add this machine by its Tailscale name and turn on tmux for it.'
if [ "$dry_run" = 1 ]; then printf '\nDry run: nothing was changed.\n'; fi
