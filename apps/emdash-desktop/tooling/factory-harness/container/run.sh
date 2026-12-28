#!/usr/bin/env bash
# The scenarios that need real uids and systemd (F1, F12, F21, F21b, F23, F25) in one container.
# Heavy: node ~/.claude/gate/gated.mjs bash tooling/factory-harness/container/run.sh
# Needs Docker, and `nx build` of @emdash/workspace-server and @emdash/mobile first.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
apps=$(cd "$here/../../../.." && pwd)
name=nb-factory-harness-$$
context=$(mktemp -d)
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$context"' EXIT

for file in workspace-server/dist/index.mjs mobile/dist/index.html; do
  [ -f "$apps/$file" ] && continue
  echo "run.sh: $file is missing; build that package first" >&2
  exit 1
done
mkdir -p "$context/server"
cp -R "$apps/workspace-server/dist" "$context/server/dist"
find "$context/server/dist" -name '*.map' -delete
cp -R "$apps/mobile/dist" "$context/server/mobile"
cp -R "$apps/workspace-server/image/rootfs" "$context/rootfs"
cp "$apps/workspace-server/runtime-deps/package.json" "$context/"
cp "$here/"{Dockerfile,setup.sh,release.sh,checks.sh} "$context/"

docker build -q -t nb-factory-harness "$context" >/dev/null
# --privileged only for systemd and the state disk's loop device; no port is published.
docker run -d --name "$name" --privileged --cgroupns=private --memory 4g \
  --sysctl net.ipv4.ip_unprivileged_port_start=1024 \
  --tmpfs /run --tmpfs /tmp:size=64m,mode=1777 nb-factory-harness >/dev/null
docker exec "$name" sh -c \
  'for i in $(seq 60); do systemctl is-system-running 2>/dev/null | grep -Eq "running|degraded" && exit 0; sleep 0.5; done; exit 1'
docker exec "$name" bash /harness/checks.sh
