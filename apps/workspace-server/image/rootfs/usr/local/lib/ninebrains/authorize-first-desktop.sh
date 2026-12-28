#!/bin/sh
# authorize-first-desktop.sh <key> [record] [server]
# Run by provision.sh, as root: lets in the desktop whose key was in host.env ('' for none).
# The record is written first, and afterwards only the key in it is accepted here. So a changed or
# replayed seed cannot add another desktop; that takes `authorize-desktop`, typed by an admin.
set -eu
key=$1
record=${2:-/etc/ninebrains/desktop-factory.pub}
server=${3:-/opt/ninebrains/versions/current/bin/emdash-workspace-server}
if [ ! -e "$record" ]; then
  printf '%s\n' "$key" >"$record"
elif [ "$(cat "$record")" != "$key" ]; then
  echo "refused: this host was set up with another desktop key, or none; run sudo $server authorize-desktop <key>" >&2
  exit 1
fi
[ -n "$key" ] || exit 0
# Changes nothing for a desktop it already knows, and refuses one that was revoked.
exec "$server" authorize-desktop "$key"
