# V: Mission Control and UI cleanup

A new surface. Do not build on the Brain UI, the "Add context" bar, the Activity badge, Pulse or
Arena. V-01 and V-03 are stage A, V-04 stage B, V-02 and V-05 stage C.

**Owns:** `apps/emdash-desktop/src/core/features/mission-control/{browser,contributions}/`,
`apps/emdash-desktop/src/core/features/machines/browser/devices/` _(new)_,
`apps/emdash-desktop/src/core/features/settings/browser/factory/` _(new)_, the Machines
gateway-URL field,
`apps/emdash-desktop/src/core/features/tasks/browser/task-titlebar.tsx`,
`apps/emdash-desktop/src/core/features/tasks/contributions/browser/context-bar.tsx`, and the call
sites that read the UI flags. **Heavy:** yes. **Depends on:** C0-A (V-01, V-03), J-02 and K-03
(V-04), N-04 (V-02), V-01, V-04, E-03, E-06 and P-04 (V-05). **Tier:** high (V-02, V-04), standard otherwise. Follow
`agents/conventions/{ui-kit,renderer-patterns}.md`; screenshots at 1440 and 390 px.

**V-01 Mission Control.** A view contributed through the slice's `contributions/browser.ts` (C0-A's
stub), behind `MISSION_CONTROL_ENABLED`. It is the landing view on the **first launch only**; after
that the app restores the last view, and `Mod+Shift+M` (command via `defineCommand`) toggles between
Mission Control and the previous view (R4-30). A **permanent sidebar item** "Mission Control" with a
Needs-you count badge is always visible while the flag is on (R5-16).

- **One row per task** (attended sessions and factory jobs alike; a task's conversations roll up
  into it), so all 10–16 attended sessions show. Rows from `deriveFleetGroup` on the desktop over the
  Brain `allJobs` live model, agent status (status, the attention `notificationType` and the
  conversation `seen` flag from `conversation-manager.ts`; R4-12), `Job.landing` and E-05's local
  signals. Row id is the task id, or `job:<jobId>` for a queued job with no task. Stage C additions
  are V-05's.
- Groups Needs you (oldest first: only real blockers), Ready for review (ready PRs with "Open PR",
  then finished turns marked "your turn" until the task is opened), Working, Done/idle
  (**collapsed** to its count by default), then a **Digest** section (proposals, blocked jobs,
  first-window stalls, overnight activity, grouped one line per subject; V-05 adds draft
  escalations). Ready PRs appear **only** in Ready for review, never also in the Digest (R5-16). Each row: name, one line of current activity, time in state, PR and CI chip, tier
  chip, diff size.
- **Untrusted text** (R4-2, R5-20): `untrustedText` on escalations and `quote` on digest items render
  in a visibly distinct container, separate from the host-written `summary`/`body`; proposal, issue,
  digest, draft and escalation text renders as plain text, or with the shared markdown component's `compact` variant with raw HTML off, no images, no
  mermaid and inert links. A link opens only through `openExternal`, only for `https:`, after a
  confirm showing the full URL. F20 on the desktop.
- A peek drawer shows the escalation and its bound payload. Pending ACP permissions are answered
  through the existing `resolvePermission` (stage A, no presence). A proposal shows its **full
  fenced body** before **Start**, and main asks for presence before acting on Start (R5-4).
- Desktop notifications follow E-05: Mission Control's replaces `agent-attention` only;
  `agent-complete` (finished turn, with its sound) is unchanged (R5-15).
- **Pause / Resume** in the view header (writes the Pause record from stage B; Resume needs presence
  in main).
- **One banner slot**: "N things need attention" opens the list (factory paused with every reason
  and Resume; later V-05's host, push and degraded items, and an H-06 lease older than 30 minutes). Never more than one banner.
- Empty state explains how to label an issue.

**V-02 Devices (stage C).** In Machines, a host gets a **gateway URL** field
(`https://<host>.<tailnet>.ts.net`) that N-04's desktop client uses. Machines → a host → Devices: **Pair a phone** generates the code locally,
asks for local presence, sends the hash (`devices.createPhonePairing`), and renders the QR locally (no
network); the QR disappears as soon as a registration arrives or the code expires. When
`devices.pending` delivers a registration, it checks challenge, origin and the code MAC, shows the
six-digit `keyFingerprint` and asks Lucas to confirm, with local presence, that the phone shows the
same digits; only then does it pin the key and call `devices.activate` (R4-1). A second registration
for the same code shows "someone else used this pairing code" and pins nothing. List devices with role, last seen and push health; **Revoke** (presence). Shows
the gateway status, the exact `tailscale serve` line when the gateway is off, the re-pair note when
the RP ID changes, the host version (an `apiVersion` major mismatch shows "host and desktop versions
do not match" and the factory stays off; no supported range, R5-21), and **Detach host**. Shows "host
does not support the factory" for older hosts.

**V-03 Hide obsolete surfaces.** Gate the Add-context bar and the Activity badge in the task titlebar,
and any remaining Brain UI entry point (anything labeled "Brain"), on the one flag
`BRAIN_ERA_UI_ENABLED` (default `false`, R3-10), hidden only while `MISSION_CONTROL_ENABLED` is on
(`hidden = MISSION_CONTROL_ENABLED && !BRAIN_ERA_UI_ENABLED`, R5-22), so no release before R-A
changes today's UI. Planner, Pulse, Arena and lane-grid entry points are
not touched: Lucas did not name them.
Hide matching settings-search entries with `withoutForkHiddenEntries`. Delete nothing.

**V-04 Settings → Factory and Stats (stage B).** First run shows only: repos to watch and GitHub
maintainers (repo admins prefilled; bot logins refused), stored as `factoryIntakeSettingsSchema`;
saving a change to either goes through main, which asks for presence (R5-4). A note says a listed
maintainer counts only while GitHub reports them as a repo admin. No
Linear field (R4-9): a note says Linear issues arrive as proposals once the host monitor runs. It
shows the monthly list-price worst case for the dollar budgets before the first enable.
**Advanced**, collapsed: the three dispatch-budget settings (concurrency, open PRs, dollars) and the
attended-prompt notice (on by default); the rest are constants (R5-21). No auto-land
toggle until K-04. A small **Stats** popover in Mission Control (not the header): PRs merged
unchanged / opened (`mergedUnchanged`) only; V-05 adds the rest.

**V-05 Stage-C additions (wave C10).** Through N-04's desktop client:

- Mission Control rows also show the host's escalations from `escalations.list`; host escalations
  are answered as role `desktop`; draft escalations sit in the Digest with **Send** (destructive
  label; main asks for presence, R5-4, superseding R2-20 here) and **Discard** (R3-9; no drafts list
  in Settings). `host` escalations show in the banner slot, not as rows.
- Header Pause also calls `factory.pause`/`resume`; the banner slot adds "host unreachable", "no
  phone can receive pushes", "push failing" and the host's degraded checks.
- Stats add pings per job, median time to answer, and pushes today and this week.
- Settings → Factory: quiet hours (21:45–08:00), "pushes per day" and the opt-in "digest ready" push
  (the only host caps, through `hostCaps.set`), monitor sources and `sendAllowed` per source (showing
  the identity-check result).

**Done when:**

- Grouping tests from fixtures cover every row of the derivation table, every `notificationType`,
  `completed` seen and unseen, `error`, `stall` first and second, proposals in the Digest, no ready
  PR in the Digest, and `no_signal`. The sidebar item and its badge count match Needs you.
- Mission Control opens on first launch only; after a restart the last view returns;
  `Mod+Shift+M` toggles back.
- Untrusted text with `<script>`, `<img onerror>`, a remote image, a mermaid block and a
  `javascript:` link renders inert, loads nothing and runs nothing (F20).
- Pairing: MAC mismatch, fingerprint not confirmed and a second registration each pin nothing.
- Browser tests: answering a pending ACP permission from the peek drawer resolves it (stage A); 16
  attended sessions give 16 rows; a host request answered on the phone disappears from Needs you
  (V-05); Pause survives a restart; several tripped rules give one banner; Start, Resume, draft Send
  and a maintainer edit without presence are refused in main; with the flag on, a finished turn
  still fires `agent-complete` as today.
- With `BRAIN_ERA_UI_ENABLED = true`, or with `MISSION_CONTROL_ENABLED = false`, the titlebar and
  entry points render exactly as on `683fba892` (snapshot test); with it `false` and Mission Control
  on, those three surfaces are absent and their settings entries
  hidden; Planner, Pulse and Arena render either way.
- With `MISSION_CONTROL_ENABLED = false`, Mission Control does not appear and the landing view is
  unchanged; with `FACTORY_ENABLED = false`, Devices and Settings → Factory do not appear.
