#!/usr/bin/env bash
# release.sh <version> [broken]: packs the server as a release in /srv/mirror, prints its SHA-256.
# `broken` passes its own check, migrates factory.db, and then never starts.
set -euo pipefail
version=$1
dir=$(mktemp -d /root/release.XXXXXX) # /tmp is small: F25 fills it
cp -a /artifact/server "$dir/server"
mkdir -p "$dir/server/bin" "/srv/mirror/$version"
cat >"$dir/server/bin/emdash-workspace-server" <<L
#!/bin/sh
set -eu
root_dir=\$(CDPATH= cd -- "\$(dirname -- "\$0")/.." && pwd)
export EMDASH_WS_APP_VERSION='$version'
exec "\$root_dir/node" "\$root_dir/dist/index.mjs" "\$@"
L
chmod 755 "$dir/server/bin/emdash-workspace-server"
if [ "${2-}" = broken ]; then
  cat >"$dir/server/dist/index.mjs" <<J
import { DatabaseSync } from 'node:sqlite';
if (process.argv.includes('--check')) { console.log('{"version":"$version"}'); process.exit(0); }
if (process.argv[2] === 'factory')
  new DatabaseSync('/var/lib/ninebrains-factory/state/factory.db').exec('update meta set value=2');
process.exit(1);
J
fi
file=/srv/mirror/$version/emdash-workspace-server-$version-linux-$(
  uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/'
).tar.gz
tar -czf "$file" -C "$dir" server
rm -rf "$dir"
sha256sum <"$file" | cut -d' ' -f1
