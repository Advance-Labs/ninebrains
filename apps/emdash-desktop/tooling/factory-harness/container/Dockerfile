# The factory host without its VM: the shipped units and rootfs, the real users, this checkout's
# server. `run.sh` assembles the build context.
FROM node:24.14.0-bookworm AS deps
WORKDIR /runtime-deps
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
  systemd systemd-sysv dbus dbus-user-session libpam-systemd curl ca-certificates xz-utils tmux \
  git ripgrep e2fsprogs jq
COPY --from=deps /usr/local/bin/node /artifact/server/node
COPY --from=deps /runtime-deps/node_modules /artifact/server/node_modules
COPY rootfs /
COPY setup.sh release.sh checks.sh /harness/
COPY server /artifact/server
RUN bash /harness/setup.sh
CMD ["/sbin/init"]
