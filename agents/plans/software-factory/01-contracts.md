# Contracts

Contracts freeze in **two steps** (decision R2-2), so nothing is frozen before the spike that could
invalidate it:

- **C0-A** (stage A) lands §2 Jobs (including the state machine), §3.3 Fleet, §4 Dispatch budgets,
  §5 Landing API, the `classify` signature in §6, and §7 Fork flags. `canLand`, `LandingFacts` and `FACTORY_AUTOLAND_ENABLED` are
  **not** frozen: they belong to held stage D and H-08/K-04 finalize them (decision R3-11).
- **C0-C** (stage C, after S0-b reports) lands §1, §3.1, §3.2, §3.4–§3.7: the host runtime, phone,
  push and monitor contracts.

Once a step merges, its sections are frozen: a lane that needs a change files a request with the
orchestrator and waits. When this page and the code disagree after a freeze, the code wins and the
C0 author updates this page. Everything a lane meets another lane at is on this page.

Rules: every change to an existing schema is additive and new fields are `.optional()`. Versioned
JSON columns use `defineVersionedSchema()`. Timestamps are Unix milliseconds. `canonicalJson` sorts
object keys recursively, emits no whitespace, and rejects non-finite numbers.

Paths: `C` = `packages/core/src`, `D` = `apps/emdash-desktop/src`, `F` = `D/core/features`,
`BC` = `packages/brain-core/src`, `GC` = `packages/gates-core/src`, `WS` = `apps/workspace-server`.

## 1. Placement and trust (C0-C)

The workspace-server protocol is unchanged (`PROTOCOL_VERSION` stays `9.1.0`): the factory is not
reached through it (decision R3-1). Factory API compatibility is the `apiVersion` in the gateway's
challenge frame (§3.6).

- **The factory runtime exists only on a host** (decision R2-3). It runs as its own process
  (`emdash-workspace-server factory`, system unit, uid `nbfactory`, binary root-owned under
  `/opt/ninebrains/versions/<ver>`). There is no local runtime: without a host, Mission Control
  derives everything on the desktop (§3.3) and notifications stay desktop notifications.
- **One transport, one auth path** (decision R3-1). The phone and the desktop both reach the factory
  only through its gateway (`127.0.0.1:844`, a port only `nbfactory` can bind, published by
  `tailscale serve` as `https://<host>.<tailnet>.ts.net`, N-03). The desktop connects over the
  tailnet as role `desktop`, authenticated by its Ed25519 `auth.hello` over the connection nonce.
  No factory traffic passes through the workspace server or any other `dev`-owned process: TLS ends
  in `tailscaled` (root) and continues on loopback to `nbfactory`, so a `dev` process can neither
  read nor alter it. The desktop takes the gateway URL only from the Machines setting Lucas entered,
  never from the workspace server, and refuses any other host name.
- **What the desktop still checks itself.** It generates phone pairing codes, checks each
  registration's code MAC, shows a key fingerprint Lucas compares with the phone's, and only then
  pins the phone key and activates the device (§3.4). It verifies every phone assertion against a
  pinned key, and refuses a `(requestId, nonce)` it already acted on (persisted record) or a
  `revision` older than its latest publish. These stop a compromised `nbfactory` from approving
  tools on the Mac **with a phone key it does not hold**. **Residual risks (SEC-51):** (1)
  `nbfactory` serves the PWA's JavaScript, so a compromised host can show payload A while asking the
  phone to sign the binding of another request the desktop really published; the desktop check
  limits the damage to requests the desktop itself published. (2) **Pairing assumes the host is
  uncompromised at pair time** (R5-14): the pairing page is the host's JavaScript, so a compromised
  host can read the code, register its own key with a valid MAC and show its own fingerprint, and
  Lucas would pin a key the host holds. The MAC and fingerprint stop attackers that do not serve the
  PWA (a same-user process that read the QR, a second registrant, a relay), not the host.
- **Host gone.** There is no outbox. The desktop escalation bridge (E-03) derives what it publishes
  from current local state, so on reconnect it republishes what is still pending (dedupe makes this
  idempotent), re-subscribes to verdicts (the host replays, §3.1) and publishes fresh fleet rows.
  Meanwhile Mission Control shows "host unreachable" and keeps working from local derivation.
  Machines → **Detach host** returns to host-less mode. A gateway whose `apiVersion` has a different
  major shows "host and desktop versions do not match" and the factory stays off (the only version
  check: no supported range, R5-21); no listener shows
  "no factory on this host".
- `factory.db` has a `meta(schema_version)` row. A runtime that finds a newer version refuses to start
  with "factory.db is from a newer version; upgrade or roll back the server". `upgrade` migrates only
  after the new binary passes a pre-migration health check, and `rollback` restores the local
  pre-upgrade copy of every DB whose schema moved (O-06). `factory.db` is never backed up off the
  VM (R5-11): disaster recovery starts it empty.

## 2. Jobs (C0-A; brain-core, shared file)

`BC/types.ts`, additive:

```ts
export const JOB_PRIORITIES = [0, 1, 2, 3, 4] as const; // 0 = urgent, 4 = none (Linear's scale)
export type JobPriority = (typeof JOB_PRIORITIES)[number];

export type JobSourceKind = "github-issue" | "linear-issue" | "roadmap" | "monitor" | "manual";
export interface JobSource {
  kind: JobSourceKind;
  externalId: string; // 'owner/repo#123', 'ADV-42', planNodeId, proposal id
  url: string | null;
  /** True only per the trust rule in J-03 (maintainer label, no non-maintainer edit since). */
  trusted: boolean;
  /** Time of the maintainer `labeled` event the trust rests on. Null when untrusted. */
  trustedLabelAt: number | null;
  /** sha256(canonicalJson({title, body})) recorded when trust was established. Null when untrusted. */
  trustedContentHash: string | null;
}

export const landingStates = [
  "branch",
  "pr_open",
  "ci_pending",
  "ready",
  "needs_human",
  "landed",
  "closed",
] as const;
export type LandingState = (typeof landingStates)[number];
export const riskTiers = ["low", "standard", "human_only"] as const;
export type RiskTier = (typeof riskTiers)[number];

export interface JobLanding {
  state: LandingState;
  tier: RiskTier; // from classify(); display only in v1
  repo: string;
  branch: string; // 'factory/<jobId>'
  baseBranch: string;
  prNumber: number | null;
  prHeadSha: string | null; // current PR head from sync
  ci: "none" | "pending" | "green" | "red";
  mergeable: boolean | null; // from GitHub's synced mergeable/mergeStateStatus
  /** Main's own squash commit (tree = verified tree, parent = verification.baseSha; R5-3). */
  lastFactoryPushSha: string | null;
  /** Base-branch SHA main fetched itself for this PR's base ref at its last sync (R5-13). */
  baseSyncSha: string | null;
  mergedSha: string | null;
  mergedHeadSha: string | null; // PR head at merge time
  /** tree(mergedSha) === tree of `git merge-tree --write-tree mergedSha^1 lastFactoryPushSha`.
   * mergedSha^1 is the base for merge-commit, squash and (one-commit) rebase merges. K-03. */
  mergedTreeMatches: boolean | null;
  mergedBy: string | null; // login; detects merges done in the GitHub UI
  mergedAt: number | null;
  reason: string | null;
  updatedAt: number;
}

export const requeueReasons = ["interrupted", "ci_red", "regate"] as const;

export interface Job {
  // ...existing fields
  /** Set by K-01/K-03 on a factory requeue; J-02 never counts `interrupted` as a block (R5-12). */
  requeueReason?: (typeof requeueReasons)[number] | null;
  priority?: JobPriority; // default 3 when absent
  source?: JobSource; // unique per project on (kind, externalId) among non-archived jobs
  repo?: string; // 'owner/name'
  baseBranch?: string; // default: project default branch
  landing?: JobLanding; // factory jobs only
}

export interface JobVerification {
  // ...existing fields
  headSha?: string; // commit the verdict was computed on (gates ran on a checkout of it)
  baseSha?: string; // merge-base the reviewer diffed against
}

/** Pure. The K-05 metric. Tree equality, so an exact "Update branch" merge does not count (R4-7). */
export function mergedUnchanged(l: JobLanding): boolean; // state 'landed' && mergedTreeMatches === true
```

**State machine** (`BC/state-machine.ts`, owned and frozen by C0-A, R5-12). The existing table is
unchanged for every job without `landing`. Factory jobs get one new move and one use of existing edges:

The table and `isTerminal` are not edited: `canTransition`/`assertTransition` take an optional
`{ landingState, requeueReason }` argument that alone allows the first move.

- `done → ready`, legal only when `job.landing` is set and `landing.state` is not `landed` or
  `closed`, with `requeueReason` `ci_red` (K-03, red CI after push) or `regate` (K-03, a head change
  that needs the gates again). `isTerminal('done')` stays true for every other job.
- An interrupted factory job (sleep, slot-wait timeout, app restart or auto-update; K-01 only) goes
  `claimed | running | verifying → failed → ready` over existing edges, with `requeueReason:
'interrupted'`. J-02's consecutive-block count skips it.

C0-A ships transition tests for both, and that `assertTransition` still throws `done → ready` for a
job without `landing` or with `landing.state` `landed`.

**Writers** (R7-arch-B1). Job state changes only through brain-core, so J-01 adds Brain-only methods,
and K-01..K-03 call them: `updateLanding(identity, jobId, landing)` (the only writer of
`Job.landing`); `requeueFactoryJob(identity, jobId, reason, feedback?)` (the only factory requeue and
writer of `requeueReason`; behaviour in [J-01](briefs/J-intake.md)); and `recordGateResult`, whose
`GateOutcomeInput` gains `headSha?` and `baseSha?`, copied to the verification. `claimJob` and
`assignJob` clear `requeueReason`, so a later real block counts.

Store: one migration in `BC/store/sqlite/migrations.ts` (J-01) adds the columns (including
`requeue_reason` and `landing_json`), a `landing_json`
column validated with zod on read, and a partial unique index on
`(project_id, source_kind, source_external_id) WHERE archived_at IS NULL`. `dispatchTick` sorts by
`(priority ?? 3) ASC, createdAt ASC, id ASC`. There is no desktop Drizzle table for landing.

**v1 `ready`** (decisions R2-11, R4-7, R5-3, R5-13): `verification.verified === true && ci ===
'green' && mergeable === true`, and the PR head is main's verified push: `prHeadSha ===
lastFactoryPushSha` (main built that commit from `verification.headSha`'s tree, so it carries
exactly what was verified), **or** the head is an exact base merge such as GitHub's "Update branch",
which needs all of: `head^1 === lastFactoryPushSha`; `head^2 === baseSyncSha`, the base-branch SHA
main fetched itself (never taken from the head commit); `baseSyncSha` descends from
`verification.baseSha`; and the head's tree **exactly equals** the tree of `git merge-tree
--write-tree <baseSyncSha> <lastFactoryPushSha>` (patch-ids are not used: they ignore whitespace and
cannot see an evil merge). A head that is neither main's push nor such a merge was pushed by
someone other than main (every lane holds the same builder PAT): `needs_human` with a digest line,
never `ready`. A base merge Lucas wants kept can be re-gated from Mission Control (`regate`). Gates run on a checkout of `headSha` with
uncommitted-change copying off, so what was verified is what is pushed (R4-21). When a job reaches
`ready`, K-03 marks its draft PR ready for review. `canLand()` (§6) is not on the v1 path; the tier
is a chip on the row. Factory jobs run with rigor testing 7, security 6 (set by K-01) so the
reviewer gate runs.

## 3. Factory runtime

Location `C/runtimes/factory/{api,node}`, shaped like `C/runtimes/catalog/`. One SQLite file,
`factory.db`, on the host. §3.3 is C0-A and is pure (no runtime needed); the rest is C0-C.

### 3.1 Escalations (C0-C)

```ts
/** blocked, merge and budget were cut (R4-10, R5-8): the host derives them from published fleet
 * rows, the published Pause record and monitor.status. stall is row state (FleetSignals.stall). */
export const escalationKinds = ["permission", "question", "draft", "host"] as const;
export const escalationUrgency = ["digest", "normal"] as const; // no 'critical' (decision R3-6)
export const producerRoles = ["desktop", "monitor", "host"] as const; // set by the runtime, never by input

export const escalationChoiceSchema = z.object({
  id: z.string().min(1), // 'allow-once', 'deny', 'later', 'send', 'discard', ...
  label: z.string().min(1).max(40),
  destructive: z.boolean(),
  /** Who may pick it. Set from the kind table; producers never send choices. */
  roles: z.array(z.enum(["phone", "desktop"])).min(1),
});

/** The exact thing approved. bindingHash = sha256hex(canonicalJson(bound)). */
export const boundPayloadSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tool"),
    provider: z.string(),
    toolName: z.string(),
    toolCallId: z.string(),
    inputJson: z.string().max(16_384),
    sessionEpoch: z.string(),
  }),
  z.object({
    type: z.literal("draft"),
    eventId: z.string(),
    target: z.object({
      source: z.enum(["github", "slack", "linear"]),
      container: z.string(),
      thread: z.string().nullable(),
    }),
    text: z.string().max(4000),
  }),
  z.object({ type: z.literal("subject"), key: z.string() }), // question, host
]);

/** What a producer sends. Choices, urgency, producer, expiresAt, revision and state are set by the runtime. */
export const escalationInputSchema = z.object({
  kind: z.enum(escalationKinds),
  title: z.string().max(80), // in-app only, never in a push
  body: z.string().max(4000), // producer-written markdown, no raw HTML, never untrusted text
  /** External text (issue, Slack, Linear). Rendered as plain text in a distinct container on both
   * devices, never inside `body` (R5-20). */
  untrustedText: z.string().max(4000).nullable(),
  subject: z.object({
    projectId: z.string().nullable(),
    taskId: z.string().nullable(),
    jobId: z.string().nullable(),
    conversationId: z.string().nullable(),
    url: z.string().nullable(),
  }),
  bound: boundPayloadSchema,
  recommended: z.string().nullable(), // a choice id from the kind table, else dropped
  dedupeKey: z.string(), // see convention below
});

export const escalationStates = [
  "open",
  "answered",
  "applied",
  "stale",
  "expired",
  "retracted",
] as const;

export const escalationSchema = escalationInputSchema.extend({
  id: z.string().min(1), // 128-bit random, base64url
  producer: z.enum(producerRoles),
  producerDeviceId: z.string().nullable(), // the publishing desktop; null for host producers
  urgency: z.enum(escalationUrgency),
  choices: z.array(escalationChoiceSchema), // the kind table's row + 'later'
  bindingHash: z.string().length(64),
  revision: z.number().int().nonnegative(), // +1 whenever `bound` changes
  createdAt: z.number().int(), // host clock
  expiresAt: z.number().int(), // host clock: createdAt + kind TTL
  state: z.enum(escalationStates),
  answer: z
    .object({
      choiceId: z.string(),
      deviceId: z.string(),
      role: z.enum(["phone", "desktop"]),
      at: z.number().int(),
      /** Phone answers: the WebAuthn assertion, relayed so the desktop can verify it itself. */
      proof: z
        .object({
          authenticatorData: z.string(),
          clientDataJSON: z.string(),
          signature: z.string(),
        })
        .nullable(),
    })
    .nullable(),
  settledAt: z.number().int().nullable(),
  retractReason: z
    .enum(["answered_elsewhere", "producer_gone", "superseded", "resolved"])
    .nullable(),
});

export const verdictBindingSchema = z.object({
  requestId: z.string(),
  choiceId: z.string(),
  bindingHash: z.string().length(64),
  revision: z.number().int(),
  deviceId: z.string(),
  /** The **nonce's** expiresAt (min(issued + 5 min, request expiresAt)), not the request's (R5-25).
   * An answer after it is refused even while the request is still open (test). */
  expiresAt: z.number().int(),
  nonce: z.string().min(22), // issued by escalations.open, single use
});
/** Challenge = sha256(canonicalJson(binding)). Async on `globalThis.crypto.subtle`, so one
 * implementation runs in Node 24, the desktop and the phone (R4-23); golden vectors in both. */
export function verdictChallenge(binding: VerdictBinding): Promise<Uint8Array>;
export function bindingHash(bound: BoundPayload): Promise<string>;
```

**Kind table** (C0-C implements it as data; the runtime enforces it). "Pushes" decides whether a
phone push may be sent; urgency only decides grouping and quiet hours.

| Kind         | Allowed producer                                                                                                                                                                                           | Urgency | Pushes                                          | Choices (+ `later`); roles                                           | TTL    | On expiry                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------- | -------------------------------------------------------------------- | ------ | ----------------------------------------------------------------- |
| `permission` | desktop (attended ACP)                                                                                                                                                                                     | normal  | yes, only when the desktop is idle (below)      | allow-once (destructive), deny; both                                 | 10 min | **withdraw**: the phone offer ends, the in-app band stays pending |
| `question`   | desktop (notice for an attended TUI session blocked on a `permission_prompt` or `elicitation_dialog`, on unless `notifyAttendedAwaitingInput` is off, R5-9; **never** `idle_prompt` or `completed`, R4-14) | normal  | yes, only when the desktop is idle              | `later` only ("go to the Mac")                                       | 4 h    | withdraw                                                          |
| `draft`      | monitor                                                                                                                                                                                                    | digest  | no                                              | send (destructive; desktop Send needs presence, R5-4), discard; both | 48 h   | expire (draft dropped, digest line)                               |
| `host`       | host (liveness checks after 2 failing periods, a send-identity mismatch, triage unavailable > 24 h; §3.5)                                                                                                  | normal  | **no** (R5-17: liveness goes by dead-man email) | ack; both                                                            | 24 h   | defer; retracted `resolved` when the check recovers               |

Blocked jobs, `needs_human`, Ready-for-review PRs, dispatch pauses, stalls and monitor caps are
**not** escalations (R4-10, R5-8): the host derives them from published fleet rows (including
`signals.stall`), the `pause` field of `fleet.publish` (E-07) and `monitor.status` as digest lines
and fleet groups. Their only actions are desktop actions in Mission Control (a stall's are Stop and
"open terminal"; there is no `nudge`, R5-7).

- **Choices come from the table** (decision R3-22). Producers send none; the runtime copies the
  row's choices and appends `later`. No table choice id is `later`.
- `later` (both roles, non-destructive) sets urgency to `digest` and stops further pushes for that
  request.
- **Nothing pierces quiet hours** (decision R3-6), including the nightly call window.
- **Presence rule.** With each `fleet.publish` the desktop sends `idleMs` (system idle time). The host
  computes `desktopActiveAt = receivedAt - idleMs`. A desktop-produced kind is never pushed while
  `desktopActiveAt` is within the last **15 minutes** and the desktop is publishing: Lucas is at the
  Mac and already sees it there. The host re-evaluates every open pushable escalation when
  `desktopActiveAt` crosses the 15-minute mark, so a `permission` raised while Lucas was active
  pushes once he goes idle (if it has not expired).
- **Drafts are escalations** (decision R3-9). A `draft` escalation is the only draft record; its
  `bound` holds `{eventId, target, text}`. Discard is `answer(discard)`; Send is `answer(send)`,
  then the monitor's `send()`, `settle(applied)` and an audit `send` entry. A draft that may not be
  sent (container not configured, `sendAllowed` false) is a digest item, not an escalation.
- No escalation offers a merge choice in v1.

**Dedupe convention.** `dedupeKey` is `<kind>:<subject>`, where the subject is one of `job:<jobId>`,
`pr:<owner/repo>#<n>`, `session:<conversationId>` (question),
`session:<conversationId>:<toolCallId>` (permission), `thread:<source>:<container>:<thread>`,
`host:<check>`. Digest `subjectKey`s also use `job:<jobId>`, `pr:<owner/repo>#<n>` and
`cap:<source>`. The kind is part of the key, so a question and a
permission on one session never collide, and two permissions in one session are two requests. At
most one escalation is `open` or `answered` per key. `publish` on an existing key keeps `id`,
`createdAt` and `expiresAt`, updates title, body and bound, recomputes urgency, and returns
`{id, deduped: true, revision}`. If `bound` changed, `revision` increments and: while `open`, every issued
nonce is voided; while `answered`, the answer is marked `stale` and the request reopens.

**Lifecycle rules** (C0-C implements them in the in-memory fake; E-01 keeps them in SQLite):

- `answer` succeeds once, while `open` and before `expiresAt` (host clock). It fails with
  `already_answered`, `expired`, `stale_binding`, `unknown_choice`, `choice_forbidden_for_role`,
  `bad_signature`, `nonce_used` or `rate_limited`. On success the state is `answered` and every other
  device sees it retracted (`answered_elsewhere`).
- **Verdict stream.** `escalations.verdicts` delivers, for the subscribing producer: every answer
  (with `proof` for phone answers) and every expiry. **On subscribe it replays** every `answered`
  request and every `expired`-but-unsettled request of that producer. The producer re-checks its own
  state, its own deadline (its publish time + TTL, its clock) and, for phone answers, the assertion
  (§3.4), acts, then calls `settle(id, 'applied' | 'stale' | 'expired')`. `settle` is idempotent and
  accepted only from the publishing producer. The phone shows "recorded, waiting for the desktop"
  while `answered`.
- The host sweeper marks `open` requests `expired` at `expiresAt` and emits them on the verdict
  stream; the producer applies the kind's expiry action and settles `expired`.
- **Epochs.** A desktop's `auth.hello` carries an `epoch` (random per app start). A new epoch must
  republish what it still waits on within 2 minutes; `open` requests it does not republish are
  retracted with `producer_gone`. An `answered` request whose producer never settles is retracted with
  `producer_gone` at `expiresAt + 24 h`, which frees its dedupe key.
- **After a rollback** (O-06) the runtime marks every `open` and `answered` escalation `expired`
  before it serves anyone, and `send()` refuses any `eventId` that already has a `send` entry in the
  audit log, which rollback never rewinds. **There is no restore of `factory.db`** (R5-11): disaster
  recovery starts it empty, so no device, nonce, pairing, push subscription, `sendAllowed` or cap
  survives, and every monitor cursor starts at "now", so nothing from before is drafted or sent
  again. The desktop is re-authorized only from `host.env` or `authorize-desktop`.

### 3.2 Factory events, triage, drafts, proposals, digest (C0-C)

```ts
export const factoryEventSchema = z.object({
  id: z.string(), // `${source}:${externalId}:${updatedAt}`
  source: z.enum(["github", "slack", "linear"]),
  kind: z.enum([
    "review_requested",
    "mention",
    "assigned",
    "comment",
    "pr_opened",
    "pr_updated",
    "ci_failed",
    "issue_opened",
    "issue_updated",
    "dm",
    "message",
  ]),
  externalId: z.string(),
  url: z.string().nullable(),
  actor: z.string().nullable(),
  container: z.string(), // 'owner/repo', 'ADV', 'C0123ABC'
  thread: z.string().nullable(), // issue/PR number, Linear issue id, Slack thread_ts
  untrustedText: z.string().max(8000), // never shown to a model unfenced
  occurredAt: z.number().int(),
});

/** The model proposes text only. It never names a target. */
export const triageVerdictSchema = z
  .object({
    action: z.enum(["ignore", "digest", "draft", "propose_job", "escalate"]),
    reason: z.string().max(300),
    draftText: z.string().max(4000).nullable(),
    job: z.object({ title: z.string().max(120), body: z.string().max(4000) }).nullable(),
  })
  .strict();

export const proposalSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  url: z.string().nullable(),
  /** J-05 uses this as the job's source, so one Linear issue is one proposed job (R4-9). */
  jobSource: z.object({ kind: z.enum(["linear-issue", "monitor"]), externalId: z.string() }),
  title: z.string().max(120),
  body: z.string().max(4000), // body is untrusted, fenced by J-04
  state: z.enum(["open", "consumed", "dismissed"]),
  createdAt: z.number().int(),
});

/** One line per subject. The digest groups by subjectKey and lists drafts and proposals first.
 * Ready PRs are not digest lines: they live in Ready for review only (R5-16). */
export const digestItemSchema = z.object({
  id: z.string(),
  at: z.number().int(),
  source: z.enum(["github", "slack", "linear", "factory"]),
  kind: z.enum([
    "event",
    "draft",
    "proposal",
    "blocked",
    "paused",
    "foreign_push",
    "job_done",
    "stall",
    "desktop_offline",
    "budget",
    "cap",
    "host",
    "later",
  ]),
  subjectKey: z.string(), // same convention as dedupeKey's subject
  count: z.number().int().min(1), // events folded into this line
  title: z.string().max(120), // in-app only
  summary: z.string().max(600), // written by the host, never untrusted text
  quote: z.string().max(600).nullable(), // untrusted text, plain text in a distinct container (R5-20)
  url: z.string().nullable(),
  escalationId: z.string().nullable(),
  eventId: z.string().nullable(),
});
```

There is no draft table: a draft is a `draft` escalation (§3.1) whose target is derived from the
event by code, never by the model. Editing a draft is not a procedure: discard it and let the
monitor redraft, or reply by hand.

### 3.3 Fleet (C0-A, pure)

`fleet.ts` imports `JobState`, `LandingState` and `riskTiers` from `@ninebrains/brain-core`, so C0-A
adds that workspace dependency to `packages/core/package.json` (a stage-A lockfile change, R4-24).

```ts
export const fleetGroups = ["needs_you", "ready_for_review", "working", "done"] as const;

export interface FleetSignals {
  // everything except time and escalations; travels on the row
  job: { state: JobState; proposed: boolean } | null;
  /** Rolled up over the task's conversations (R4-12). `completed` is set by the TUI Stop hook at
   * every turn end; `notificationType` is the attention type that set `awaiting-input`
   * (`permission_prompt`, `elicitation_dialog`, `idle_prompt`, ...; null when the provider sends
   * none). `seen` is the existing per-conversation seen flag. */
  agent: {
    status: "working" | "idle" | "awaiting-input" | "error" | "completed";
    notificationType: string | null;
    seen: boolean;
  } | null;
  landing: { state: LandingState; ci: "none" | "pending" | "green" | "red" } | null;
  /** E-05's watchdog (R5-8): row state, not an escalation, so it travels on fleet.publish and the
   * host re-derives it. 'second' is a blocker. */
  stall: "first" | "second" | null;
}
export interface FleetInput extends FleetSignals {
  /** The deriver's own clock: the desktop's when it derives locally, the host's when it re-derives. */
  now: number;
  previousGroup: FleetGroup | null;
  receivedAt: number | null; // host clock; null when derived on the desktop
  /** Stages A/B: pending ACP permissions only (local). Stage C: host escalations. */
  escalations: Array<{ kind: EscalationKind; state: EscalationState; urgency: EscalationUrgency }>;
}

export const fleetRowSchema = z.object({
  id: z.string(), // taskId; `job:<jobId>` for a queued job that has no task yet
  name: z.string(),
  activity: z.string().max(120),
  group: z.enum(fleetGroups),
  signal: z.enum(["live", "no_signal"]),
  sinceMs: z.number().int(),
  signals: fleetSignalsSchema, // lets the host re-derive with its clock and its escalations
  pr: z
    .object({
      number: z.number().int(),
      url: z.string(),
      ci: z.enum(["none", "pending", "green", "red"]),
    })
    .nullable(),
  diff: z.object({ added: z.number().int(), removed: z.number().int() }).nullable(),
  tier: z.enum(riskTiers).nullable(),
  escalationIds: z.array(z.string()),
  sourceDeviceId: z.string(),
  receivedAt: z.number().int().nullable(), // host clock; null on the desktop
});

/** Pure. null = not a fleet row. */
export function deriveFleetGroup(
  input: FleetInput,
): { group: FleetGroup; signal: "live" | "no_signal" } | null;
```

The host re-runs `deriveFleetGroup` on every published row with **host** `now`, host `receivedAt` and
the host's escalations, and serves that result in `fleet.rows`. The phone only displays it; it never
derives and never compares its clock with the host's. The phone's offline banner uses time since the
last frame arrived on its socket (local monotonic clock).

"Open" below means state `open` only; an `answered` escalation never places a row in Needs you
(decision R3-21). The host attaches an escalation to a row when its `subject.taskId` equals the row
`id`, or `subject.jobId` matches `job:<jobId>`, and lists it in `escalationIds`. `host` escalations
have no task or job, so they never attach to a row: they show only in the phone's Needs-you inbox
and the desktop banner (R5-25). **Blocker** means agent `error`, agent `awaiting-input` whose
`notificationType` is `permission_prompt`, `elicitation_dialog` or null (an unknown type is treated
as a blocker), or `stall === 'second'`. **Finished turn** means agent
`completed`, or `awaiting-input` with `notificationType` `idle_prompt` (R4-12). First match wins:

| #   | Input                                                                                                                    | Result                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `job.proposed`, or the job is archived (`archivedAt` set)                                                                | `null` (proposals live in the digest; archived jobs are not rows)                                                                                                                                                |
| 2   | `receivedAt !== null && now - receivedAt > 60_000` (stale)                                                               | `needs_you` if an open escalation matches row 4; else `working` if any escalation on the row is `answered` (activity "answered, waiting for the desktop"); else `previousGroup ?? 'working'`. Always `no_signal` |
| 3   | No job, no agent, no landing                                                                                             | `previousGroup ?? 'done'`, `no_signal`                                                                                                                                                                           |
| 4   | Open escalation of kind `permission` or `question`                                                                       | `needs_you`                                                                                                                                                                                                      |
| 5   | Agent blocker                                                                                                            | `needs_you`                                                                                                                                                                                                      |
| 6   | Job `blocked` or `failed`; landing `needs_human`                                                                         | `needs_you`                                                                                                                                                                                                      |
| 7   | Landing `ready`                                                                                                          | `ready_for_review`                                                                                                                                                                                               |
| 8   | Agent finished turn and `seen === false` (activity "your turn")                                                          | `ready_for_review`                                                                                                                                                                                               |
| 9   | Job `ready` (queued), `claimed`, `running`, `verifying`; agent `working`; landing `branch`, `pr_open` or `ci_pending`    | `working`                                                                                                                                                                                                        |
| 10  | Job `done` with landing absent, `landed` or `closed`; agent `idle`, or a finished turn with `seen === true`, with no job | `done`                                                                                                                                                                                                           |
| 11  | Anything else                                                                                                            | `previousGroup ?? 'working'`, `no_signal`                                                                                                                                                                        |

`draft` escalations and `stall === 'first'` never place a row in Needs you; they show in the
Digest section. A finished turn is never a blocker: it waits in Ready for review until Lucas opens the
task. A test covers every row, every job, landing and agent state, and every `notificationType`
(`permission_prompt`, `elicitation_dialog`, `idle_prompt`, null) and every `stall` value, including
`completed` → Ready for review and never `no_signal`, and `stall: 'second'` → Needs you.

### 3.4 Devices, pairing and push (C0-C)

```ts
export const deviceSchema = z.object({
  id: z.string(),
  role: z.enum(["phone", "desktop"]),
  label: z.string().max(40),
  tokenHash: z.string().length(64).nullable(), // phone: sha256 of the bearer token
  credential: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("webauthn"),
      credentialId: z.string(),
      publicKeyCose: z.string(),
      signCount: z.number().int().nonnegative(),
      backupEligible: z.boolean(),
      backupState: z.boolean(),
      rpId: z.string(),
    }),
    z.object({ type: z.literal("ed25519"), publicKey: z.string() }), // desktop, key in safeStorage
  ]),
  pushSubscription: z
    .object({ endpoint: z.string().url(), p256dh: z.string(), auth: z.string() })
    .nullable(),
  lastTestPushAckAt: z.number().int().nullable(),
  /** Phone devices are inert (token refused) until the desktop calls devices.activate (R4-1). */
  activatedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
});

export const phonePairingSchema = z.object({
  codeHash: z.string().length(64), // sha256(code); the code itself never reaches the host
  expiresAt: z.number().int(),
  usedAt: z.number().int().nullable(),
  registrations: z.number().int(), // a second registration voids the pairing
}); // TTL 10 minutes, single use, phone role only

/** What the phone sends to devices.register. Never the code (R4-1). */
export const phoneRegistrationSchema = z.object({
  codeHash: z.string().length(64), // lookup id only
  attestation: z.object({ attestationObject: z.string(), clientDataJSON: z.string() }),
  /** HMAC-SHA256(key = code, credentialId || publicKeyCose), base64url. Only the desktop can check it. */
  mac: z.string(),
  label: z.string().max(40),
});

/** Shown on both screens before pinning: first 6 decimal digits of
 * sha256(credentialId || publicKeyCose), as "123 456". */
export function keyFingerprint(
  credentialId: Uint8Array,
  publicKeyCose: Uint8Array,
): Promise<string>;

export const nonceSchema = z.object({
  nonce: z.string(),
  deviceId: z.string(),
  requestId: z.string(),
  expiresAt: z.number().int(), // min(issued + 5 min, request expiresAt)
  usedAt: z.number().int().nullable(),
}); // stored in factory.db, consumed in the answer transaction

/** Endpoint hosts a push subscription may use. Anything else is refused at setPushSubscription. */
export const PUSH_ENDPOINT_HOSTS = [
  "*.push.apple.com",
  "fcm.googleapis.com",
  "*.push.services.mozilla.com",
  "*.notify.windows.com",
] as const;

/** The only push payload. Encrypted (RFC 8291) before it leaves the host. */
export const pushPayloadSchema = z
  .object({
    v: z.literal(1),
    kind: z.enum(["needs_you", "digest", "test"]),
    count: z.number().int().nonnegative(),
    ref: z.string().nullable(), // requestId or null; no names, repos or text
  })
  .strict();
```

- **Phone pairing is anchored on the desktop** (decisions R2-1, R4-1). The desktop generates the
  32-byte code itself, sends only `sha256(code)` to the host (after local presence), and shows a QR
  of `https://<host>/pair#<code>` (a URL fragment, so the code never reaches `tailscaled` or gateway
  logs). The QR disappears as soon as a registration arrives or the code expires.
  1. The phone registers a WebAuthn credential over the challenge `sha256("nb-pair:" + code)` and
     sends `devices.register(phoneRegistrationSchema)`: the **code hash** as a lookup id, never the
     code, plus `mac = HMAC-SHA256(code, credentialId || publicKeyCose)`. The host sees the challenge
     in `clientDataJSON` but cannot compute the MAC, so it cannot substitute a credential of its own.
  2. The host verifies the attestation, creates the device **inert** (its token is refused for
     everything) and relays the registration on `devices.pending`. A second registration for the
     same code hash voids the pairing: nothing is pinned, both devices are revoked, and the desktop
     shows "someone else used this pairing code".
  3. The desktop checks the challenge, origin and MAC itself, then shows `keyFingerprint(...)` and
     asks Lucas to confirm, with local presence, that the phone shows the same six digits. Only then
     does it **pin** the public key and call `devices.activate(id)`.
     The desktop verifies every phone verdict against a pinned key before acting; an assertion from an
     unpinned key is refused. Tests (scoped to what they prove, R5-14): a relay or proxy that sees
     only the code hash and the relayed client data, and does **not** serve the PWA, cannot produce a
     registration the desktop pins; a same-user process that read the QR and registers first voids the
     pairing and pins nothing (F12). Nothing here protects pairing against a compromised `nbfactory`;
     that is SEC-51 risk 2.
- **One assertion verifier** (N-04), used by host and desktop alike, checks: signature against the
  pinned key, `rpIdHash === sha256(RP ID)`, `clientDataJSON.type === 'webauthn.get'`, origin
  `https://<RP ID>`, the UV flag, the challenge, and `revision` equal to the latest published. The
  desktop also records every `(requestId, nonce)` it acted on and refuses a repeat.
- **Desktop keys are never paired over Wire.** A desktop's Ed25519 public key reaches the host only
  through `host.env` at image build or `emdash-workspace-server authorize-desktop <pubkey>` run by
  `admin` with sudo.
- Counter rule: if the stored and received `signCount` are both 0, skip the comparison; otherwise the
  received value must be greater. The nonce is the replay control in every case.
- VAPID JWTs carry `sub` (a `mailto:` from config). The PWA reads the host's current
  `applicationServerKey` with `devices.pushKey`, compares it with the one it subscribed with and
  resubscribes on change. `PushSender.applicationServerKey()` backs it: base64url of the uncompressed
  P-256 point, or `null` until N-05 has created the key.
- **Test-push ack** (R4-29) is not a Wire call: the service worker, inside the push event, sends
  `POST /push-ack` with body `{deviceToken, ref}` (same origin, so the gateway's Origin and Host
  checks apply). The gateway checks the token hash and that `ref` is the latest test push for that
  device, then sets `lastTestPushAckAt`; it does nothing else, and is rate-limited per device.

### 3.5 Monitor, host caps, heartbeat (C0-C)

```ts
export const monitorConfigSchema = z.object({
  github: z
    .object({
      orgs: z.array(z.string()),
      user: z.string().nullable(),
      sendAllowed: z.boolean().default(false),
    })
    .nullable(),
  linear: z
    .object({ teams: z.array(z.string()), sendAllowed: z.boolean().default(false) })
    .nullable(),
  slack: z
    .object({
      channels: z.array(z.string()),
      dmsAndMentionsOnly: z.boolean().default(true),
      sendAllowed: z.boolean().default(false),
    })
    .nullable(),
});

/** Host-side caps. Only these are tunable (R5-21); dispatch budgets are desktop-side (§4). */
export const hostCapsSchema = z.object({
  quietHours: z
    .object({ start: z.string(), end: z.string() })
    .nullable()
    .default({ start: "21:45", end: "08:00" }),
  maxPushesPerDay: z.number().int().min(0).default(5),
  digestPushAtQuietEnd: z.boolean().default(false), // opt-in "digest ready" push
});
/** Constants, not settings (R5-21). */
export const HOST_TZ = "America/Toronto";
export const MAX_PUSHES_PER_HOUR = 3;
export const MAX_PUSHES_PER_SUBJECT_PER_HOUR = 1;
export const COALESCE_WINDOW_MINUTES = 10;
export const MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR = 10;
export const MAX_TRIAGE_RUNS_PER_HOUR = 20;
export const MAX_TRIAGE_USD_PER_DAY = 1;
export const TEST_PUSH_SLOT = { weekday: 2, time: "11:00" } as const; // Tuesday, HOST_TZ (R5-16)

const sourceStatus = z.object({
  enabled: z.boolean(),
  paused: z.boolean(),
  lastPollAt: z.number().int().nullable(),
  lastOkAt: z.number().int().nullable(),
  effectiveIntervalMs: z.number().int(), // after X-Poll-Interval / Retry-After
  error: z.enum(["auth_expired", "rate_limited", "network", "config"]).nullable(),
  capped: z.boolean(),
});
export const monitorStatusSchema = z.object({
  github: sourceStatus,
  linear: sourceStatus,
  slack: sourceStatus,
  triage: z.object({
    runsThisHour: z.number().int(),
    usdToday: z.number(),
    lastOkAt: z.number().int().nullable(),
    consecutiveFailures: z.number().int(),
    capped: z.boolean(),
    error: z.enum(["auth_expired", "rate_limited", "unavailable", "invalid_output"]).nullable(),
  }),
  push: z.object({
    activeSubscriptions: z.number().int(),
    lastPushOkAt: z.number().int().nullable(),
    consecutiveFailures: z.number().int(),
    pushesToday: z.number().int(),
    pushesThisWeek: z.number().int(),
  }),
  host: z.object({
    version: z.string(),
    apiVersion: z.string(),
    schemaVersion: z.number().int(),
    paused: z.boolean(),
    rebootRequiredSince: z.number().int().nullable(),
    diskFreeBytes: z.number().int(),
    versionsLockAgeDays: z.number().int(),
    tailnet: z.enum(["ok", "down", "unknown"]),
    devServerActive: z.boolean(),
  }),
});

export const heartbeatSchema = z.object({
  hostTime: z.number().int(),
  paused: z.boolean(),
  deadMan: z.enum(["ok", "fail", "unset"]),
  lastDeadManAt: z.number().int().nullable(),
});

/** Written every dead-man period by O-01's root tailnet-status timer (owner root, readable by
 * nbfactory) from `tailscale status --json` and `tailscale serve status --json`; read by E-06 (R5-18). */
// /var/lib/ninebrains-factory/state/tailnet-status.json
export const tailnetStatusSchema = z.object({
  at: z.number().int(),
  backendState: z.string(),
  tagged: z.boolean(),
  keyExpired: z.boolean(),
  serveMappingPresent: z.boolean(),
});
```

**Host checks** (E-06; decisions R3-7, R4-22). This table is the only paging policy: E-06 and
00-design §5 copy it word for word. Each check is _liveness_ or _degraded_:

| Check                                                                                                                                                                                                                                                                       | Class                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Server unhealthy                                                                                                                                                                                                                                                            | liveness (no ping at all) |
| A credential `auth_expired` or rejected (source, triage, Sentinel, VAPID)                                                                                                                                                                                                   | liveness                  |
| Free disk below 10 GB on the root filesystem, or below 1 GB on the state filesystem                                                                                                                                                                                         | liveness                  |
| Tailnet ingress down: `tailscaled` BackendState not `Running`, the node untagged or its key expired, or the `tailscale serve` mapping for the gateway host absent (`tailnet-status.json`; a missing or stale file counts as down)                                           | liveness                  |
| Push broken: zero active subscriptions while phone devices exist for more than 24 h, or the weekly test push unacked for more than 24 h                                                                                                                                     | liveness                  |
| A source with no successful poll for 60 minutes                                                                                                                                                                                                                             | liveness                  |
| Push send failures (any number in a row); triage `rate_limited`, `unavailable` or `invalid_output`; source errors younger than 60 minutes; a source behind 3× its effective interval; reboot required; versions lock over 60 days; `dev`'s workspace-server unit not active | degraded                  |

A liveness check reports `/fail` and raises one in-app `host` escalation only after failing on **2
consecutive** dead-man periods, and clears after 2 consecutive passes; clearing retracts its
escalation (`resolved`). **Liveness reaches Lucas by dead-man email only; `host` escalations are
never pushed** (R5-17). Degraded checks never touch the dead-man and never push: they are digest
lines and `monitor.status` fields. Triage `rate_limited` (the subscription's usage limit) is never a
failure; triage `unavailable` or `invalid_output` for more than 24 h raises one in-app `host`
escalation (no `/fail`, no push) so a silent triage outage is seen within a day.

### 3.6 Wire contract `factoryContract` (C0-C)

**Handshake.** On connect the server speaks first: `{type: 'challenge', connNonce, serverTime,
apiVersion: '1.0'}`. Within 5 s the client sends `auth.hello`; any other frame, or none, closes the
socket. A client refuses a different major `apiVersion`.

```ts
export const authHelloSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("phone"), deviceToken: z.string() }),
  z.object({
    role: z.literal("desktop"),
    deviceId: z.string(),
    epoch: z.string(),
    signature: z.string(),
  }), // Ed25519 over canonicalJson({op:'hello', connNonce, epoch})
  z.object({ role: z.literal("none") }), // only devices.register may follow
]);
```

- **Desktop:** the hello signature authenticates the whole connection; there is no per-request
  signature or sequence (decision R3-1). Desktop main holds **one** factory connection (N-04's
  client) and every desktop caller goes through it. Procedures marked _presence_ are called by
  desktop main only after a local presence check (Touch ID through
  `systemPreferences.promptTouchID` on macOS, a typed confirmation elsewhere). The host cannot see
  presence; it is a desktop-side check against same-user code driving the renderer (R5-4). Besides
  the procedures marked below, main asks for presence before `escalations.answer` with `send` on a
  draft, before `proposals.consume` (Start), and before the desktop-only actions dispatch Resume and
  edits to `repos`/`githubMaintainers` (§4).
- **Phone:** `auth.uv({assertion})` over `sha256(canonicalJson({op:'uv', connNonce}))` starts a UV
  session **bound to that connection** for 15 minutes; a valid answer refreshes it. Opening costs
  one Face ID and each answer its own, because each answer signs its own payload. **Every phone read
  except `heartbeat` and `fleet.counts` needs a UV session** (decision R3-8). `factory.pause` from the
  phone carries an assertion over `sha256(canonicalJson({op:'factory.pause', connNonce}))`; a replay
  can only pause again, because a resume closes every phone connection that paused (the next pause
  is signed over a new nonce).
- Host producers (monitor, host checks) call the runtime in-process, not over Wire.

| Procedure / model                                                 | Roles                                                          | Notes                                                                                             |
| ----------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `auth.hello`, `auth.uv`                                           | all / phone                                                    | first frame; UV session                                                                           |
| `escalations.publish(input)` → `{id, deduped, revision}`          | desktop                                                        | kind must be allowed for the producer                                                             |
| `escalations.verdicts` live stream                                | desktop                                                        | replays on subscribe (§3.1)                                                                       |
| `escalations.settle(id, outcome)`                                 | desktop                                                        | publishing producer only; idempotent                                                              |
| `escalations.retract(id, reason)`                                 | desktop                                                        | publishing producer only                                                                          |
| `escalations.list` live model (open, answered + last 50 closed)   | desktop; phone (UV)                                            | filtered by kind it is the drafts list                                                            |
| `escalations.open(id)` → `{escalation, nonce}`                    | phone (UV)                                                     |                                                                                                   |
| `escalations.answer({binding, proof})`                            | phone (assertion, UV), desktop (**presence** for draft `send`) | role must be in the choice's `roles`                                                              |
| `fleet.publish({rows, idleMs, pause})`                            | desktop                                                        | `pause` is the desktop's `factoryPauseSchema` record; host stamps `receivedAt`, re-derives (E-07) |
| `fleet.rows` live model                                           | desktop; phone (UV)                                            | host-derived                                                                                      |
| `fleet.counts` live model                                         | desktop, phone                                                 | `{needs_you, ready_for_review, working, done}` only                                               |
| `digest.list({since})`                                            | desktop; phone (UV)                                            |                                                                                                   |
| `proposals.list`                                                  | desktop                                                        |                                                                                                   |
| `proposals.consume(id)` / `proposals.dismiss(id)`                 | desktop, **presence** / desktop                                | consume = Start                                                                                   |
| `monitor.status`                                                  | desktop; phone (UV)                                            |                                                                                                   |
| `monitor.configure(config)`                                       | desktop, **presence**                                          |                                                                                                   |
| `hostCaps.get` / `hostCaps.set`                                   | desktop / desktop, **presence**                                |                                                                                                   |
| `factory.pause({reason})`                                         | desktop, phone (assertion)                                     | intake, dispatch, monitor, push                                                                   |
| `factory.resume`                                                  | desktop, **presence**                                          |                                                                                                   |
| `devices.createPhonePairing({codeHash})` → `{expiresAt}`          | desktop, **presence**                                          | §3.4                                                                                              |
| `devices.pending` live stream (registrations to check and pin)    | desktop                                                        | carries `mac` and attestation                                                                     |
| `devices.activate(id)`                                            | desktop, **presence**                                          | after the fingerprint match (§3.4)                                                                |
| `devices.register(phoneRegistrationSchema)` → `{deviceId, token}` | none                                                           | phone role only; token inert until activated                                                      |
| `devices.list`                                                    | desktop                                                        |                                                                                                   |
| `devices.revoke(id)`                                              | desktop, **presence**                                          | closes open sockets                                                                               |
| `devices.pushKey` → `{applicationServerKey}`                      | phone                                                          | VAPID public key, `null` until the host has one (§3.4)                                            |
| `devices.setPushSubscription(sub)`                                | phone                                                          | host allowlist (§3.4)                                                                             |
| `heartbeat` live model                                            | desktop, phone                                                 |                                                                                                   |

Each role's allowlist is exactly the rows naming it. Nothing outside `factoryContract` is reachable
from the gateway in v1, except the static PWA files and `POST /push-ack` (§3.4). The desktop
client sends `Origin: https://<host>` like a browser, so the gateway's exact-Origin check applies to
it too (R4-28).

The factory process also listens on a Unix socket under `/run/ninebrains-factory/` (owner
`nbfactory`, mode 0600 in a 0700 dir; R4-25). It serves only `health` and the read-only status
`doctor` prints, for root (`doctor` runs with sudo). `dev` has no access; F12 tests it. The audit log is read on the host (`emdash-workspace-server doctor
--audit`); it is not a Wire procedure.

### 3.7 Ports and wiring (C0-C)

C0-C ships each port with a fake **and** a placeholder `index.ts` in the owner's folder that exports
the fake (for example `C/runtimes/factory/node/push/index.ts`). The composition root
(`C/runtimes/factory/node/runtime.ts`) imports those `index.ts` files and never changes again; each
owner replaces its own `index.ts` export. The same holds for the process entry
(`WS/src/factory/main.ts`) and the CLI: C0-C turns `WS/src/index.ts` into a table that loads one file
per command from `WS/src/commands/<name>.ts`. `factory` is complete in C0-C (it starts
`WS/src/factory/main.ts`); stubs ship for `triage` (P), `authorize-desktop` (N), and `backup`,
`restore`, `upgrade`, `rollback`, `doctor` (O). C0-C also pre-declares every config key in
`WS/src/config.ts` (gateway address and host name, RP ID, mobile dist dir, backup target, pinned
version, VAPID subject, dead-man), so N, O and E-06 only read them.

```ts
export interface EscalationPublisher {
  // E-03's desktop bridge is the only caller
  publish(
    input: EscalationInput,
  ): Promise<Result<{ id: string; deduped: boolean; revision: number }, PublishError>>;
  onVerdict(
    handler: (v: {
      id: string;
      choiceId: string | null;
      expired: boolean;
      proof: VerdictProof | null;
      binding: VerdictBinding | null;
    }) => void,
  ): Unsubscribe;
  settle(id: string, outcome: "applied" | "stale" | "expired"): Promise<void>;
  retract(id: string, reason: "resolved" | "superseded"): Promise<void>;
}
export interface TriageModel {
  // P implements (client of the triage unit)
  run(input: {
    rule: string;
    container: string;
    fencedText: string;
  }): Promise<
    Result<TriageVerdict, "invalid_output" | "capped" | "auth_expired" | "rate_limited" | "failed">
  >;
}
export interface PushSender {
  applicationServerKey(): Promise<string | null>; // base64url, null until a key exists
  // N implements on `web-push` (declared in packages/core)
  send(
    sub: PushSubscription,
    payload: PushPayload,
    opts: { urgency: "normal" | "high"; ttlSec: number },
  ): Promise<Result<void, "gone" | "rejected" | "network">>;
}
/** `slack-app-token` only if S0-a picks Socket Mode for A4 (R5-25). No notifications PAT (R5-19),
 * no backup key (R5-11). `linear-api-key` holds the Linear OAuth app actor token. */
export const secretNames = [
  "github-sentinel-app.pem",
  "slack-bot-token",
  "slack-app-token",
  "linear-api-key",
  "vapid-private.jwk",
  "dead-man-url",
] as const;
export const triageSecretNames = ["claude-triage-token"] as const; // nbtriage's own store
export interface SecretStore {
  // P implements, host only
  get(name: SecretName): Promise<Result<string, "missing" | "unsafe_permissions">>;
  set(name: SecretName, value: string): Promise<Result<void, "unsafe_permissions">>;
}
export interface GitHubAppTokenMinter {
  // P implements (node:crypto JWT), host only, Sentinel only
  mint(
    repo: string,
    permissions: Partial<
      Record<"pull_requests" | "issues" | "checks" | "metadata", "read" | "write">
    >,
  ): Promise<Result<{ token: string; expiresAt: number }, "auth" | "network">>;
}
export interface AuditLog {
  // E-01 implements; file is chattr +a (O-01)
  append(e: {
    at: number;
    type:
      | "verdict"
      | "settle"
      | "send"
      | "pair"
      | "revoke"
      | "pause"
      | "resume"
      | "configure"
      | "upgrade"
      | "rollback";
    deviceId: string | null;
    requestId: string | null;
    bindingHash: string | null;
    detail: string;
  }): void; // `send` detail names the exact endpoint
}
```

Desktop-side ports (C0-A, stage B):

```ts
export interface JobWorktreeProvisioner {
  // K implements, J calls
  provision(
    job: Job,
  ): Promise<
    Result<
      { taskId: string; worktreePath: string; branch: string },
      "unsupported_provider" | "disk_floor" | "failed"
    >
  >;
  reap(jobId: string): Promise<void>;
}
export interface BaseCiStatus {
  // K implements from synced PR data, J-02 reads
  get(repo: string, branch: string): "green" | "red" | "pending" | "unknown";
}
```

## 4. Dispatch budgets (C0-A, desktop)

Stored in desktop app settings (versioned JSON), read and written only on the desktop (decision
R2-6). Host caps are §3.5.

```ts
// D/core/features/brain/api/factory-budgets.ts
/** Only these are settings (R5-21); the rest are the constants below. */
export const factoryBudgetsSchema = z.object({
  maxConcurrentFactoryJobs: z.number().int().min(0).default(1),
  maxOpenFactoryPrs: z.number().int().min(0).default(3),
  /** List-price equivalent (a throttle under the subscription, R2-14). R-B replaces this default
   * with ~4× the measured cost of its first real job (R4-15). */
  maxUsdPerDay: z.number().min(0).default(25),
  /** Stage C phone notice for attended TUI blockers only (permission or elicitation prompt), never
   * a finished turn (R4-14). On by default (R5-9). */
  notifyAttendedAwaitingInput: z.boolean().default(true),
});
export const BUDGET_TZ = "America/Toronto"; // defines "today"
export const MAX_JOBS_PER_DAY = 10;
/** Awake time, minus time a gate process of this job waits for a heavy slot (H-06 `waiting/`
 * entries). Sleep and slot waits never count; a timeout during either is not a block (R3-12, R4-15). */
export const MAX_WALL_CLOCK_MINUTES_PER_JOB = 30;
export const MIN_FREE_DISK_GB = 20;
export const PAUSE_ON_BASE_RED = true;
export const PAUSE_AFTER_CONSECUTIVE_BLOCKS = 3; // `requeueReason: 'interrupted'` never counts

/** Settings → Factory intake (R4-26). No secrets: the builder PAT stays in the app secret service,
 * and there is no Linear key on the desktop (R4-9). */
export const factoryIntakeSettingsSchema = z.object({
  repos: z.array(z.string()), // 'owner/name'
  /** GitHub maintainers per repo: admins read at configure time, editable. Bot logins (nb-bot, the
   * Sentinel App) are refused here and never count as maintainers. Being listed is necessary, not
   * sufficient: J-03 also requires a live `admin` permission from GitHub at each sync (R5-4).
   * Edits to `repos` or this field need presence in main. */
  githubMaintainers: z.record(z.string(), z.array(z.string())),
});

/** Machines → host record, additive (read by N-04's client, edited by V-02). */
export const factoryHostSettingsSchema = z.object({
  gatewayUrl: z.string().url().nullable(), // 'https://<host>.<tailnet>.ts.net' only
});
export const factoryPauseSchema = z.object({
  // persisted; survives restarts (stage B)
  paused: z.boolean(),
  reason: z.string().nullable(),
  at: z.number().int().nullable(),
  source: z.enum(["user", "budget", "host"]).nullable(),
});
```

In stage C, when the heartbeat reports `paused: true` the desktop writes this record with `source:
'host'` (J-05); only a desktop Resume (with presence, R5-4), which also calls `factory.resume`,
clears it. A stale or
unreachable heartbeat changes nothing: the persisted record governs (decision R3-15).

All four records live in the desktop's versioned app settings. The desktop factory key, the pinned
phone keys and the builder PAT live in safeStorage-backed entries; H-05 adds the userData file that
holds them to `SECRET_HOME_PATHS` and the sandbox deny list.

## 5. Landing API (C0-A, desktop)

`F/landing/api/` holds only the Wire contract for K's desktop controller: `landing.status` (per repo:
builder credential present, and ruleset found only if S0-a shows the builder PAT can read branch
rules; otherwise the field is dropped). The landing record itself is
`Job.landing` (§2).

## 6. Landing policy

**Tiers (C0-A signature; H-03 implements in stage B).** One source of truth:
`packages/gates-core/src/landing-tiers.json` with `lowAllowPatterns`, `humanOnlyPatterns` and
`protectedPatterns`. In stage B the only reader is `GC/classify.ts` (desktop, tier chip), tested
against `packages/gates-core/src/landing-tiers.fixtures.json`. The second reader, in
`tooling/scripts/merge-pr.mjs`, is written by H-09 in stage D against the same fixtures (R4-11).
`classify` returns the literal union `'low' | 'standard' | 'human_only'`, which is structurally
assignable to brain-core's `RiskTier`, so gates-core takes **no** new dependency and H-03 makes no
lockfile change (R5-24).

```ts
export interface ChangedPath {
  path: string;
  previousPath: string | null; // renames: both paths are classified
  mode: "file" | "executable" | "symlink" | "submodule";
  modeChanged: boolean;
}
export function classify(paths: ChangedPath[], tiers: LandingTiers): RiskTier;
```

`classify`: any symlink, submodule or mode change, or any path (either side of a rename) matching
`humanOnlyPatterns` → `human_only`; else every path matching `lowAllowPatterns` and none matching
`protectedPatterns` → `low`; else `standard`.

**`canLand` (stage D, H-08; not on the v1 merge path and not frozen by C0-A, decision R3-11).**

```ts
export interface LandingFacts {
  verification: JobVerification | undefined;
  rigor: { testing: number; security: number };
  headSha: string;
  changedPaths: ChangedPath[]; // from the PR, against base
  diffLines: number;
  testTamper: boolean; // deleted tests, added .skip/.only, edited gate config
  ciOkOnHead: boolean; // from require-green with the workflow-path check (H-02)
  securityReviewOnHead: boolean; // SHA-bound review (H-04)
  rulesetNoBypass: boolean; // read from the API, not assumed
  tiers: LandingTiers; // protectedPatterns read from CODEOWNERS at the base SHA
}
export type LandingDecision =
  | { ok: true; tier: "low" }
  | { ok: false; tier: RiskTier; reasons: string[] };
export function canLand(facts: LandingFacts): LandingDecision;
```

`ok: true` requires all of: `verification.verified === true`, `verification.headSha === headSha`,
`rigor.testing >= 7 && rigor.security >= 6`, tier `low`, `diffLines <= 400`, `!testTamper`,
`ciOkOnHead`, `rulesetNoBypass`. For `standard`, the refusal reasons include
`security_review_missing` whenever a protected path changed and `securityReviewOnHead` is false.
`human_only` is never mergeable from any escalation, in v1 or later.

## 7. Fork flags (C0-A)

C0-A adds these to `D/core/primitives/app-identity/api/fork-flags.ts` in one security-sensitive edit,
so no other lane touches that file:

```ts
/** Stage A: Mission Control view (plan software-factory). */
export const MISSION_CONTROL_ENABLED: boolean = false;
/** Stages B and C: intake, landing, host factory, monitor, phone (SEC-48..55). */
export const FACTORY_ENABLED: boolean = false;
/** Upstream "Add context" bar and Activity badge in the task titlebar, and remaining Brain UI
 * entry points (anything labeled "Brain"). Hidden for Ninebrains (Lucas, 2026-12-24), but only
 * while MISSION_CONTROL_ENABLED is on (R5-22): `hidden = MISSION_CONTROL_ENABLED && !BRAIN_ERA_UI_ENABLED`. */
export const BRAIN_ERA_UI_ENABLED: boolean = false;
```

Planner, Pulse and Arena get no flag and stay as they are (decision R3-10). `FACTORY_AUTOLAND_ENABLED`
is added by K-04 when stage D is built; that is the one later edit to this file.

`MISSION_CONTROL_ENABLED` flips in release A, `FACTORY_ENABLED` in release B. `FACTORY_ENABLED`
implies `MISSION_CONTROL_ENABLED`. With `MISSION_CONTROL_ENABLED` on, Mission Control is the landing
view on the first launch only; after that the app restores the last view, and `Mod+Shift+M` toggles
between Mission Control and the previous view.
