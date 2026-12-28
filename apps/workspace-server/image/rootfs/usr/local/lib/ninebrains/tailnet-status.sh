#!/bin/sh
# Writes tailnet-status.json (tailnetStatusSchema): root's view of Tailscale.
set -eu
status=$(tailscale status --json 2>/dev/null) || status='{}'
serve=$(tailscale serve status --json 2>/dev/null) || serve='{}'
json=$(jq -cn --argjson s "${status:-null}" --argjson v "${serve:-null}" '{
  at: (now * 1000 | floor),
  backendState: ($s.BackendState // "Unknown"),
  tagged: (($s.Self.Tags // []) | index("tag:nb-host") != null),
  keyExpired: ($s.Self.Expired // false),
  serveMappingPresent: ((($v.TCP // {}) | length) > 0)
}')
# Written as nbfactory: it is nbfactory's directory, so root never follows a link planted there.
printf '%s\n' "$json" | runuser -u nbfactory -- sh -c \
  'cd /var/lib/ninebrains-factory/state && cat >tailnet-status.tmp && mv -f tailnet-status.tmp tailnet-status.json'
