# E: needs-you signals, escalations, delivery and watchdogs

**Owns:** `packages/core/src/runtimes/factory/node/{escalations,delivery,audit,heartbeat,fleet}/` _(new)_,
`apps/emdash-desktop/src/core/features/escalations/` _(new: stall watchdog, local signals,
escalation bridge, ACP phone answers)_, `apps/emdash-desktop/src/core/services/notifications/`,
`packages/core/src/runtimes/acp/node/session/permission-broker.ts`.
**Heavy:** yes. **Tier:** critical for E-03 (ACP). E-05 is stage A; E-01, E-02, E-03, E-06 and
E-07 are stage C (decision R2-3: no escalation store before there is a second device). E-08 is
stage B.

There is no blocking Claude TUI permission hook in v1 (decision R1-11): factory jobs run `claude -p`
unattended with no prompts, and attended TUI prompts are surfaced, not answered.

**E-05 Local signals (stage A; depends on C0-A).**

- Stall: a session whose agent status is `working` with no output or status change for 15 minutes
  of **awake time** and with no live child process (from `packages/core/src/runtimes/resource-usage/`;
  local sessions only: host sessions are not watched in v1), becomes a first-window stall (Digest).
  Windows restart on Electron `powerMonitor` `resume` (R3-12). E-08 adds "not holding a gate lease"
  in stage B (R3-19, R4-27); E-05 ships without it. Still stalled after a
  second 15-minute window → second-window stall (Needs you). A stall is **row state**, written to
  `FleetSignals.stall` (`'first'`/`'second'`), never an escalation (R5-8). Actions: `stop` and "open
  terminal"; there is no `nudge` (R5-7).
- Pending ACP permissions from `PermissionBroker` become local signals so their rows sit in Needs
  you; the peek drawer answers them through the existing `resolvePermission`. No expiry is added:
  the in-app band waits as today (test).
- Feed pending permissions into `FleetInput.escalations` and stalls into `FleetSignals.stall`, both
  in memory (no store, no publish).
- Desktop notifications (R4-13): with `MISSION_CONTROL_ENABLED` off, nothing changes. With it on,
  Mission Control's notification **replaces** today's `agent-attention` notification only (gate that
  path in `services/notifications/`, never fire both). The finished-turn `agent-complete`
  notification and its sound stay **exactly as today** (R5-15). One OS notification fires when
  a row **enters** Needs you for a real blocker (permission or elicitation prompt, error, blocked
  job or `needs_human`, second-window stall), deduped per row until it leaves, suppressed while
  that task is the focused view; clicking it opens that row. A finished turn (`completed`, or
  `awaiting-input` from `idle_prompt`) raises no Mission Control notification; `agent-complete`
  still fires for it as today.

**E-01 Store (stage C; depends on C0-C).** SQLite stores in `factory.db` replacing C0-C's in-memory
ones; must pass C0-C's rules suite unchanged. Answers, nonce consumption and audit append happen in
one transaction (test two answers racing). The sweeper expires requests at `expiresAt`; the verdict
stream replays answered and expired-unsettled requests on subscribe; `settle` is idempotent and only
from the publishing producer; answered + 24 h → `producer_gone`. The `meta(schema_version)` row and
the refuse-newer check. Append-only audit log (JSONL, `O_APPEND`, file created by O-01 with `chattr
+a`, rotated by a root timer, never rewritten) via the `AuditLog` port. Keep 30 days of closed rows
and digest lines.

**E-02 Delivery (stage C; depends on E-01).** Runtime-side policy driven by the kind table and host
caps:

- Pushes only for kinds whose table row says so; urgency from the table (`digest` or `normal`;
  there is no `critical`, R3-6). `later` moves to the digest. `host` **never pushes** (R5-17): host
  problems reach Lucas by dead-man email.
- **Presence rule:** no push for a desktop-produced kind while `desktopActiveAt` (from
  `fleet.publish` `idleMs`) is within 15 minutes and the desktop is publishing. Re-evaluate open
  escalations when `desktopActiveAt` crosses 15 minutes, so a request held back while Lucas was at
  the Mac pushes when he walks away.
- Quiet hours (default 21:45–08:00 in `HOST_TZ`): no pushes at all. A "digest ready" push when
  quiet hours end only if `digestPushAtQuietEnd` is on (default off) and the digest holds a draft
  or proposal.
- The weekly visible test push goes out at a fixed slot (`TEST_PUSH_SLOT`, Tuesday 11:00), is outside
  every cap, needs no tap and is left out of push stats (R5-16).
- Caps: `maxPushesPerDay` (setting), `MAX_PUSHES_PER_HOUR`, `MAX_PUSHES_PER_SUBJECT_PER_HOUR`
  (constants, R5-21). **Coalescing:** the first item pushes immediately (t=0); items arriving within
  `COALESCE_WINDOW_MINUTES` after it fold
  into one follow-up "N items need you" push at the window's end. Over a cap → digest.
- Calls the `PushSender` port (N-05). Desktop OS notifications are not changed by E-02.

**E-03 Desktop bridge and phone ACP answers (stage C; depends on E-01, N-04).** The only desktop
producer (decision R2-9). It observes state other lanes own and publishes through
`EscalationPublisher`:

- `permission`: `PermissionBroker` computes the `tool` bound payload (`inputJson =
canonicalJson(toolCall.rawInput)`, `toolCallId`, session epoch). On a verdict the bridge verifies
  the phone's assertion against the **pinned** credential (N-04) over `verdictChallenge(binding)`,
  checks requestId and bindingHash against what it published, the epoch and its own deadline,
  resolves through `resolvePermission`, then settles `applied`, `stale` or `expired`. **Expiry
  withdraws the phone offer only**: settle `expired`, leave the in-app band pending. An answer in the
  band retracts the escalation (`resolved`).
- The bridge also keeps its own replay record: it acts on a nonce once, and refuses a verdict for an
  older `revision` than its latest publish, or with a wrong `rpIdHash`, origin, type or no UV flag
  (N-04's shared verifier).
- The replay record (nonces acted on, latest `revision` per request) is **persisted** in the
  desktop DB, so an app restart cannot replay an old verdict.
- `question` (`notifyAttendedAwaitingInput`, **on by default**, R5-9; `later` only) **only** from an
  attended TUI session in `awaiting-input` whose `notificationType` is `permission_prompt` or
  `elicitation_dialog`; never from `idle_prompt` or `completed` (R4-14). It publishes only
  `permission` and `question` (R5-8): blocked, ready, paused, budget and stall states reach the host
  through fleet rows (`signals.stall`) and the `pause` field. It sends no choices; the runtime fills them.
- On reconnect or a new epoch it republishes what is still pending and re-subscribes to verdicts.
  There is no outbox.
- Publishes `fleet.publish({rows, idleMs, pause})` every 10 s and on change over N-04's desktop
  client; `pause` is the persisted `factoryPauseSchema` record.

**E-06 Host heartbeat, dead-man, Pause, alarms (stage C; depends on E-01).** In the factory process:
`heartbeat` model every 30 s. Host checks are classed by this table, copied word for word from
contracts §3.5 (R3-7, R4-22):

| Check                                                                                                                                                                                                                                                                       | Class                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Server unhealthy                                                                                                                                                                                                                                                            | liveness (no ping at all) |
| A credential `auth_expired` or rejected (source, triage, Sentinel, VAPID)                                                                                                                                                                                                   | liveness                  |
| Free disk below 10 GB on the root filesystem, or below 1 GB on the state filesystem                                                                                                                                                                                         | liveness                  |
| Tailnet ingress down: `tailscaled` BackendState not `Running`, the node untagged or its key expired, or the `tailscale serve` mapping for the gateway host absent (`tailnet-status.json`; a missing or stale file counts as down)                                           | liveness                  |
| Push broken: zero active subscriptions while phone devices exist for more than 24 h, or the weekly test push unacked for more than 24 h                                                                                                                                     | liveness                  |
| A source with no successful poll for 60 minutes                                                                                                                                                                                                                             | liveness                  |
| Push send failures (any number in a row); triage `rate_limited`, `unavailable` or `invalid_output`; source errors younger than 60 minutes; a source behind 3× its effective interval; reboot required; versions lock over 60 days; `dev`'s workspace-server unit not active | degraded                  |

One dead-man pinger
every 5 minutes: GET `<url>/fail` with the reason only when a liveness check failed on 2
consecutive periods; it clears after 2 passes; otherwise GET the URL; no request if unset. A
liveness failure raises one in-app `host` escalation (`host:<check>`, never pushed, R5-17),
retracted `resolved` on recovery. Degraded checks are digest lines and banners only. Triage
`unavailable` or `invalid_output` for more than 24 h raises one in-app `host` escalation (no `/fail`).
The tailnet check reads `/var/lib/ninebrains-factory/state/tailnet-status.json`, written by O-01's
root timer (R5-18). `factory.pause`/`resume` stops intake (J-05
persists it on the desktop), dispatch, monitor and push, persisted and audited. An expired or rejected credential raises one `host` escalation per secret.
A desktop whose `apiVersion` major differs is refused at the handshake (the only version check,
R5-21). `monitor.status.host` reports version, `apiVersion`, schema version, `rebootRequiredSince`
(`/var/run/reboot-required`; a digest line after 7 days), free disk, versions-lock age (digest line
over 60 days), `tailnet` and `devServerActive`.

**E-07 Host fleet projection (stage C; depends on E-01).** `fleet.publish` stores the desktop's rows,
`idleMs` and `pause`; the host re-derives each row's group with `deriveFleetGroup` (never trusts the
desktop's group), joins escalations to rows by `subject.taskId` or `job:<jobId>`, runs the 60 s
`no_signal` timer on the host clock, serves `fleet.rows` and `fleet.counts`, and writes one
`desktop_offline` digest line per outage naming the factory jobs in flight. It also writes the
digest lines that used to be escalations (R4-10): `blocked` for a row whose job is `blocked` or
`failed` or whose landing is `needs_human`, `stall` for a row with `signals.stall` set, `paused`
(and `budget` when the Pause `source` is `budget`) from `pause`, and a `cap` line per source when
`monitor.status` reports it capped, each deduped by subject key. Ready PRs are **not** digest lines:
they live only in Ready for review (R5-16).

**E-08 Lease check in the stall watchdog (stage B; depends on H-06, E-05).** Import H-06's
read-only `isHoldingLease(pid, startTime)` and treat a session whose process tree holds or waits for
a gate slot as not stalled. Test (R3-19): a session waiting 40 minutes for a heavy slot raises no
stall. A row whose request was answered on the phone shows Working, "waiting for the desktop"
(contracts §3.3).

**Done when:**

- E-05: silent session → first-window stall at 15 min, Needs you at 30 min; a child-running
  session raises nothing; a fake suspend of 1 h raises nothing on resume; stalls appear only in
  `FleetSignals.stall`; a pending ACP permission sits in Needs you and is answered from the drawer;
  the band still works with no expiry; one notification per entry, click opens the row; with
  `MISSION_CONTROL_ENABLED` on, a finished turn still fires `agent-complete` and its sound exactly as
  with the flag off (F10).
- E-01: C0-C's rules suite passes against SQLite, plus the concurrent-answer race, nonce reuse and
  replay-on-subscribe tests.
- E-02: kind-table pushes, the presence rule (active desktop → zero pushes; walking away pushes the
  held request), quiet hours including
  the 21:50–22:30 call window, the three caps, first push at t=0 and five more folded into one
  follow-up, `later`, the opt-in end-of-quiet-hours push, `host` never pushed, the test push at its
  fixed slot and outside stats, and F19's push counts.
- E-03: changed tool input → `stale`; a forged or unpinned assertion, a wrong origin or rpIdHash,
  an old revision refused; expiry → phone offer
  withdrawn, band still answerable; replay refused; desktop paused while answered → phone sees
  `answered` until settle (F9); reconnect republishes without duplicates.
- E-06: every row of the table above has a test; healthy → ping; a liveness failure for one period
  → no `/fail`; for two → `/fail` with reason and one unpushed `host` escalation, retracted on
  recovery (F17 in harness form); `tailnet-status.json` reporting `tailscaled` stopped, or stale, →
  `/fail` within 15 min; triage `unavailable` for 25 h → one in-app `host` escalation, no `/fail`; triage rate-limited for 1 h → zero pushes and no `/fail`; 3 push send failures →
  degraded only; zero subscriptions for 24 h → `/fail` and no push; state filesystem under 1 GB →
  `/fail` (F25); paused source excluded; Pause blocks dispatch, polling and pushes and survives a
  restart.
- E-07: re-derivation ignores a desktop-sent group; `no_signal` at 60 s; one offline line with the
  in-flight count (F15); blocked, stall, paused, budget and cap lines appear once per subject from
  rows, `pause` and `monitor.status`; a ready row writes no digest line.
- E-08: the R3-19 test passes; a session holding no lease still stalls.
