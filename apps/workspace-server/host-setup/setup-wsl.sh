#!/bin/sh
# Renamed to setup-linux.sh. Kept for older instructions, including ones that download only this file.
set -eu
next=$(dirname -- "$0")/setup-linux.sh
if [ -f "$next" ]; then exec sh "$next" "$@"; fi
work=$(mktemp /tmp/ninebrains-setup-linux.XXXXXX)
curl -fsSL --proto '=https' -o "$work" \
  https://raw.githubusercontent.com/Advance-Labs/ninebrains/main/apps/workspace-server/host-setup/setup-linux.sh
exec sh "$work" "$@"
