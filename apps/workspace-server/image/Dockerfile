# Tools for build.sh and boot-test.sh where the machine has none (macOS, or a clean Linux box).
FROM --platform=linux/amd64 ubuntu:24.04 AS amd64

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates cloud-init curl e2fsprogs git openssh-client qemu-system-x86 qemu-utils xorriso
# boot-test.sh asks `health` with the artifact's own x86-64 client. On arm64 that runs emulated
# (binfmt, as Docker Desktop and colima set up) and needs the x86-64 loader and libraries.
COPY --from=amd64 /usr/lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu
COPY --from=amd64 /usr/lib64 /usr/lib64
RUN [ -e /lib64 ] || ln -s usr/lib64 /lib64
