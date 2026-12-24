#!/bin/sh
# Root only: the append-only flag has to come off to rename the log. Rotations are kept.
# ponytail: no pruning; audit lines are ids and reasons. Prune when `doctor` shows the disk filling.
set -eu
cd /var/log/ninebrains-audit
[ -s audit.log ] || exit 0
chattr -a audit.log
old=audit.log.$(date -u +%Y%m%dT%H%M%SZ)
mv audit.log "$old"
# History stays readable by the factory (it never resends a recorded send) and can never change.
chmod 0440 "$old"
chattr +i "$old"
install -m 0660 -o root -g nbfactory /dev/null audit.log
chattr +a audit.log
