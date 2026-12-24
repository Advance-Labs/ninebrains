# R: releases, cut-over and docs

**Owns:** `docs/guide/`, `agents/architecture/`, `agents/README.md`. **Heavy:** no.
**Depends on:** the stage's I job, and the matching sections of the
[Lucas checklist](../03-lucas-checklist.md).

**R-A, R-B (User go).** An agent prepares, Lucas runs: a PR that flips `MISSION_CONTROL_ENABLED`
(R-A) or `FACTORY_ENABLED` (R-B) to `true`, then `pnpm run release:prepare`; Lucas publishes. R-B needs H-11
merged (C11 closed) or Lucas's written acceptance of the gap in `STATUS.md`. R-B's
script includes the brain-core DB backup, `claude /status`, and the one-time F22 check. After R-B's
first real factory job, set `maxUsdPerDay` to about four times that job's list-price cost and
record both numbers in `STATUS.md` (R4-15).

**R-C (User).** Follow [cut-over](../02-execution.md#cut-over). An agent may write the step-by-step
script with exact commands; only Lucas runs anything on Zephyr, the phone or real accounts. Record
F16–F18 in `STATUS.md`, and confirm the node is tagged, not ephemeral, with key expiry off. From a
`dev` shell on `nb-host`, `curl` and `nc` to the Mac's tailnet address must fail (R4-8).

**R-03.** User guide pages, **one screen each** (details behind links): "Mission Control" (groups,
"your turn" in Ready for review, digest, Later, Pause, the one banner), "Your merge flow" (the U-1
paragraph: agents' PRs come from `nb-bot`, you approve and merge in **GitHub Mobile** on the phone,
or by fast user switching to the separate macOS user; private client-repo PRs are read with `gh pr
view`/`gh pr diff`, never in a browser on the agent user (R5-23); your own ninebrains
changes go up as `nb-bot` and you approve them; other repos use the work PAT; **trust Mission
Control's tier and verification chips, not the PR body**, which any lane could edit; start with the
PR's "What you need to read" paragraph), "Run the factory" (GitHub labels, trust and edits, Linear
issues arrive as proposals, budgets, billing source, what lands, keeping the Mac awake with
`caffeinate -s` on AC), "Phone" (pair and compare the six-digit number, what a notification means;
in v1 the phone **answers ACP permission prompts and sends monitor drafts**, and a Claude TUI
session blocked on a prompt is only a "go to the Mac" notice; quiet hours, revoke, re-pair after a
host rename), "Host" (image, VirtualBox, upgrade with `gh attestation verify` on the Mac and
`--sha256`, rollback, the `catalog.db` backup and quarterly drill, disaster recovery with an empty
`factory.db` and triage-token rotation, dead-man by email only, break-glass `ssh nb-host-admin`; WSL
and macOS as best-effort), "Monitor" (sources,
identities, what it may and may not do). An **ops runbook table**
whose every row starts with `doctor`: "no ping came" (Pause, quiet hours, caps,
`monitor.status.push`, subscriptions, test-push ack), "phone says can't reach nb-host" (Tailscale off
or VPN On Demand off on the phone), "phone says host offline" (`tailscale status`, VM state on
Zephyr, `journalctl`; if the tailnet is down, `ssh nb-host-admin` over the 2228 forward), "dead-man
email" (liveness check named in `/fail`, including tailnet ingress), "monitor looks quiet"
(source errors, `auth_expired`, triage `rate_limited`), "host unreachable for days" (Detach host).
Known limits page: only `catalog.db` is backed up, on Zephyr's disk, and `factory.db` starts empty
after a rebuild; `nb-host`'s disks are unencrypted on Zephyr, which
also runs the CI runners; Windows 10 end of support and forced reboots; the work-PAT residual risk
in other repos; a compromised host can ask the phone to sign a different request the desktop
published, and pairing assumes the host is not compromised at pair time (SEC-51, both risks); the
pre-push check is advisory; the Sentinel App's Issues write (SEC-54). Architecture page for the factory runtime. Keep this
plan's entry in `agents/README.md` current.

**Handoff to Lucas** (in the R-C PR body and the "Host" page): the host is a pinned Ubuntu 24.04 cloud
image plus a generated seed, not a custom Linux distribution. That is a deliberate substitution for
his request (decision R1-24, non-goals); say why in two sentences and how to ask for more.

**Done when:** guide pages build and match the shipped behavior; `STATUS.md` updated; the plan is
listed in `agents/README.md`.
