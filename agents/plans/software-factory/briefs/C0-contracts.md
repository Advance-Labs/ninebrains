# C0: contracts, fakes, flags and wiring

Split in two (decision R2-2) so nothing is frozen before the spike that could change it. Paths per
[`01-contracts.md`](../01-contracts.md).

## C0-A (stage A)

**Owns:** `packages/core/src/runtimes/factory/api/fleet.ts` _(new)_,
`packages/brain-core/src/types.ts`, `packages/brain-core/src/state-machine.ts` (R5-12),
`apps/emdash-desktop/src/core/primitives/app-identity/api/fork-flags.ts`,
`apps/emdash-desktop/src/core/features/landing/api/` _(new)_,
`apps/emdash-desktop/src/core/features/brain/api/factory-budgets.ts` _(new)_,
`packages/core/package.json` (the `@ninebrains/brain-core` dependency only, plus the lockfile
update; R4-24), and registrations in
`apps/emdash-desktop/src/core/manifests/` for the stub slices.
**Heavy:** yes. **Depends on:** approval. **Tier:** critical (brain-core, fork flags).

1. §2: `Job` (with `requeueReason`), `JobSource` (with `trustedLabelAt`), `JobLanding` (with
   `mergeable`, `lastFactoryPushSha`, `baseSyncSha`, `mergedTreeMatches`), `mergedUnchanged`,
   `JobVerification` SHAs. No patch-ids (R4-7). No SQL migration; J-01 does that. The state machine
   edges of §2: factory-only `done → ready` (landing set and not `landed`/`closed`) and interrupts
   over `failed → ready`; `isTerminal('done')` unchanged for other jobs; frozen after merge.
2. §3.3: `FleetSignals` (agent `completed`, `notificationType`, `seen`; R4-12; `stall`, R5-8), `FleetInput`,
   fleet row (id rule), `deriveFleetGroup` implemented and pure, plus the escalation enums it reads
   (`escalationKinds` = `permission`, `question`, `draft`, `host`; states, urgency) as plain
   constants. Host escalations never attach to a row; archived jobs are not rows.
3. §4: `factoryBudgetsSchema` (four settings, the rest constants, R5-21; awake-time wall clock minus slot waits, $25 default),
   `factoryPauseSchema` (with `source`), `factoryIntakeSettingsSchema`, `factoryHostSettingsSchema`
   (R4-26). §5:
   `landing.status` contract. §6: `ChangedPath`, `LandingTiers`, `classify` signature with a fake
   that returns `human_only`. **Not** `canLand` or `LandingFacts` (stage D, R3-11). The desktop
   ports `JobWorktreeProvisioner` and `BaseCiStatus` with fakes.
4. §7: the three fork flags (`MISSION_CONTROL_ENABLED`, `FACTORY_ENABLED`, `BRAIN_ERA_UI_ENABLED`),
   each with its doc comment; `BRAIN_ERA_UI_ENABLED` hides only while `MISSION_CONTROL_ENABLED` is
   on (R5-22). Not `FACTORY_AUTOLAND_ENABLED`; K-04 adds it.
5. Stub slices with empty contributions so manifests never need a later lane: `F/intake`,
   `F/landing`, `F/mission-control`, `F/escalations`, and a Settings → Factory section placeholder.

**Done when:**

- Schema round-trip tests pass; an old `Job` row without the new fields parses.
- `deriveFleetGroup` has a test per row of its table, per job, landing and agent state and per
  `notificationType`, including `awaiting-input` from `permission_prompt` → Needs you, from
  `idle_prompt` → Ready for review, `completed` unseen → Ready for review and seen → Done, `error`,
  `proposed` → `null`, archived → `null`, `stall: 'second'` → Needs you, `stall: 'first'` not, and
  `no_signal` from `receivedAt` after 60 s.
- State-machine tests: `done → ready` allowed only for a factory job with open landing and a
  `ci_red`/`regate` reason, refused without landing or with `landed`/`closed`; `running → failed →
ready` with `interrupted`; every existing transition unchanged.
- With every flag at its value in §7, the app renders as on `683fba892` except the three hidden
  surfaces (one flag); with `MISSION_CONTROL_ENABLED = false` no new code runs (tests).

## C0-C (stage C, after S0-b reports)

**Owns:** the rest of `packages/core/src/runtimes/factory/api/`,
`packages/core/src/runtimes/factory/node/{runtime.ts,index.ts}` _(new, composition root)_, the
placeholder `index.ts` in every owner folder (handed to the owner on merge),
`apps/workspace-server/src/factory/main.ts` _(new)_, `apps/workspace-server/src/commands/factory.ts`
_(new, complete)_, `apps/workspace-server/src/index.ts` (command table),
`apps/workspace-server/src/commands/*.ts` stubs, `apps/workspace-server/src/config.ts` (keys), and
the manifest registration for Machines → Devices. The workspace-server protocol and gateway are
**not** changed (R3-1).
**Heavy:** yes. **Depends on:** S0-b. If S0-b falls back (device token + passcode, Capacitor or
ntfy), adjust §3.4 and §3.6 here before freezing; that is why this step waits. **Tier:** critical.

1. Every type in §1, §3.1, §3.2, §3.4–§3.7: the apiVersion messages; escalation input (no
   `choices`, no `escalate`) and record (with `revision`), choices with `roles`, the **kind table as
   data** (urgency, pushes, choices, roles, TTL, expiry action), bound payload, async `bindingHash`,
   `verdictChallenge` and `keyFingerprint` on `globalThis.crypto.subtle` (R4-23), `canonicalJson`; events, triage verdict (no target, `rate_limited`),
   proposal (with `jobSource`), digest item with `subjectKey` and `count`; device (with
   `activatedAt`), phone pairing (with `registrations`), `phoneRegistrationSchema`, nonce,
   `PUSH_ENDPOINT_HOSTS`, push payload; monitor config and status (triage `capped`, host
   `tailnet`, `apiVersion`), host caps (three fields; the rest constants), heartbeat,
   `tailnetStatusSchema`, the host-check classes; `untrustedText` on escalations and `quote` on digest
   items;
   `authHelloSchema`; every port. No draft schema: a draft is a `draft` escalation (R3-9).
2. `factoryContract` with every procedure, role, auth column and live model in §3.6, the
   server-first handshake, and `createInMemoryFactoryRuntime()` implementing the lifecycle rules:
   role, producer-kind and choice-role checks, choices copied from the kind table, UV-gated phone
   reads (presence is desktop-side), dedupe on `<kind>:<subject>` with the update rules, single answer,
   retraction, `revision` bumps that void nonces and stale answers, verdict replay on subscribe,
   idempotent settle, expiry with the kind's expiry action, `expireAllOpen()` for rollback,
   epochs and `producer_gone` (including answered + 24 h), `later`, urgency and pushes from the table.
3. The composition root importing each owner's placeholder `index.ts`; the factory process entry
   (own Unix socket: `nbfactory`, 0600 in a 0700 dir, `health` and `doctor` status only;
   `meta(schema_version)` refusing a newer `factory.db`); `commands/factory.ts`
   complete (runs the runtime as `nbfactory`); the command table with stubs for `triage`,
   `authorize-desktop`, `backup`, `restore` (both `catalog.db` only), `upgrade`, `rollback`,
   `doctor`; every config key pre-declared (including the pinned server SHA-256).
4. A short `C/runtimes/factory/README.md` naming the owner of each `node/` subfolder and command file.

**Done when:**

- Schema round-trip tests pass; `pushPayloadSchema` and `triageVerdictSchema` are `.strict()`.
- `verdictChallenge`, `bindingHash` and `keyFingerprint` are stable across key order and change when
  any field does; one golden-vector file passes under Node and in a browser test (Web Crypto).
- `devices.register` with a code instead of a hash, a second registration for one hash, and an
  unactivated device's token are refused; `fleet.publish` takes `pause`.
- The in-memory runtime passes a rules suite that lanes reuse against their real stores: double
  answer, expired, an answer after the **nonce's** `expiresAt` while the request is still open (the
  binding's `expiresAt` equals the nonce's, R5-25), stale binding, retraction, dedupe returns the
  same id, kinds on one session do not collide, a `stall` or `budget` kind refused, wrong producer kind refused, a phone picking a desktop-only choice refused, a producer
  sending choices refused, a phone read without UV refused, a bound change bumping `revision`,
  settle only by the publisher and idempotent, replay on
  re-subscribe, `later` stops pushes, `producer_gone` after the grace and after answered + 24 h.
- A connection that sends anything before `auth.hello`, or nothing for 5 s, is closed (fake clock);
  the server's challenge frame comes first.
- Workspace-server tests and repo typecheck pass; with `FACTORY_ENABLED` false the server starts no
  factory process (test).
