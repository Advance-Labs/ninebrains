#!/bin/sh
# Root only: the append-only flag has to come off to rename the log. Rotations are kept.
# ponytail: no pruning; audit lines are ids and reasons. Prune when `doctor` shows the disk filling.
set -eu
cd /var/log/ninebrains-audit
[ -s audit.log ] || exit 0
chattr -a audit.log
mv audit.log "audit.log.$(date -u +%Y%m%dT%H%M%SZ)"
install -m 0620 -o root -g nbfactory /dev/null audit.log
chattr +a audit.log
