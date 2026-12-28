# Factory Runtime

The software factory turns approved work into pull requests on the desktop. An optional host adds a
monitor, a phone gateway and push. The [plan](../plans/software-factory/README.md) has the reasons;
this page says where the code is and what must stay true.

**State.** Dark: `MISSION_CONTROL_ENABLED` and `FACTORY_ENABLED` are `false` in
`src/core/primitives/app-identity/api/fork-flags.ts`. No stage is released. Auto-land does not exist.
[`STATUS.md`](../plans/software-factory/STATUS.md) lists what was checked and what was not. The user
pages start at [`docs/guide/software-factory.md`](../../docs/guide/software-factory.md).

## Processes

| Process | Runs as | Owns |
|---|---|---|
| Desktop main | the user | Intake, dispatch, gates, landing, budgets and Pause, pinned phone keys. Works without a host |
| `emdash-workspace-server factory` | `nbfactory` | `factory.db`, secrets, monitor, delivery, push, gateway. Refuses to run as root |
| `emdash-workspace-server triage` | `nbtriage` | One Claude token; runs `claude` with no tools |
| `emdash-workspace-server` (the shared daemon) | `dev` | `catalog.db`, agents. No factory traffic passes through it, and `PROTOCOL_VERSION` does not cover the factory |
| Phone app (`apps/mobile/`) | the phone | A passkey and a device token. Static files, served by the gateway |

The separate users exist only on the `nb-host` image. On WSL the factory would share the agents' user.

## Code map

Paths that start with `src/` or `tooling/factory-harness/` are relative to `apps/emdash-desktop/`.

| Part | Path |
|---|---|
| Contract, schemas, role table, in-memory runtime (browser-safe) | `packages/core/src/runtimes/factory/api/` |
| Host services, one folder each | `packages/core/src/runtimes/factory/node/`, owners in its [README](../../packages/core/src/runtimes/factory/README.md) |
| Process entry, status socket and gateway | `apps/workspace-server/src/factory/` |
| `upgrade`, `rollback`, `doctor`, `backup`, `restore`, `authorize-desktop` | `apps/workspace-server/src/commands/`, `apps/workspace-server/src/daemon/` |
| Image, units, installers | `apps/workspace-server/image/`, `apps/workspace-server/host-setup/` |
| Issue intake and the trust rule | `src/core/features/intake/node/` |
| Budgets, Pause, dispatch | `src/core/features/brain/node/` (`budgets.ts`, `dispatcher.ts`) |
| Commit, secret scan, PR, PR sync | `src/core/features/landing/node/` |
| Risk tiers | `packages/gates-core/src/landing-tiers.json` |
| Stall detection, bridge to the host | `src/core/features/escalations/node/` |
| Desktop identity, attachment to one host, pairing | `src/core/features/machines/node/factory-identity/` |
| Mission Control | `src/core/features/mission-control/` |
| Wiring, only with the flags | `src/main/bootstrap/boot/ninebrains/` (`create-ninebrains-services.ts`, `create-intake.ts`, `create-factory-host.ts`) |
| End-to-end scenarios | `tooling/factory-harness/` |

## Flows

**Issue to PR.** `IntakeService` polls labeled issues and decides trust (`trust.ts`). Untrusted work
stays `proposed`. The dispatcher asks the budget gate, the job runs in its own worktree, and the gates
run in a checkout the worker cannot write. `factory-landing.ts` makes one commit, scans it, pushes
`factory/<jobId>` as the builder account and opens a draft PR. `landing-sync.ts` polls the PR each
minute: it marks it ready on green CI, requeues on red CI or a conflict, hands an unverified or
foreign head to a human, and records merges. Nothing here merges.

**Permission to phone and back.** `EscalationBridge` compares what is pending with what it published,
so there is no outbox. The host stores the request (`api/lifecycle.ts`) and `node/delivery/` decides
about a push. The phone signs the hash of the payload it shows. The host checks the signature and
relays it; the desktop checks it again against the key it pinned, then applies it.

**Event to reply.** `node/monitor/` polls, `rules.ts` routes, `pipeline.ts` queues for triage. A draft
becomes an escalation. `send()` in `node/drafts/` is the only code that posts, only for an answered
`send`, only to the event's own thread.

**Host trouble.** `node/heartbeat/` checks every five minutes and pings an outside dead-man service.
`HOST_CHECKS` in `api/monitor.ts` is the whole paging policy.

## Rules to keep

- **The host is not trusted.** The desktop verifies every phone answer itself. Never act on a verdict,
  a proposal or a device key only because the host sent it.
- **A new procedure needs a row in `FACTORY_ACCESS`** (`api/contract.ts`), for the smallest role. The
  gateway serves `factoryContract` only: no files, git or terminals.
- **Pushes carry no content.** `pushPayloadSchema` has a version, a kind, a count and a reference.
- **Text from GitHub, Slack, Linear or an agent is data.** Fence it for a model, keep it in
  `untrustedText`, render it as plain text.
- **Presence** is asked in desktop main, for resume, start, send, pairing, revoking and settings.
- **`factory.db` is never backed up.** A schema change raises `FACTORY_DB_SCHEMA_VERSION`
  (`apps/workspace-server/src/factory/main.ts`) and must work with `upgrade` and `rollback`.
- **Audit before acting.** A send writes its entry first, so a crash loses a reply and never repeats
  one.
- `api/` must stay browser-safe: the phone imports it.
- With `FACTORY_ENABLED` on, automations are refused. An ACP session starts only with the limits of an
  attended terminal session: `resolveAcpAgentLimits` decides them in desktop main, `limits` on the
  ACP start input carries them, and the ACP runtime applies them last to the agent process and its
  terminals. With `requireLimits` it starts no process without them. A new limit on terminal
  sessions (`tui-conversation-provider.ts`) must be added there too. See SEC-48 to SEC-55 in the [threat model](../../docs/THREAT-MODEL.md).

## Limits

- ACP is the only source of a `permission` escalation. ACP stays refused on another host, in the task
  of an automation or a factory job, for a provider with extra CLI arguments, and for a provider that
  cannot apply an MCP or plugin limit it needs (`IAcpBehavior.limitSession`; only Claude has it).
- The image's `factory.env` (`apps/workspace-server/image/provision.sh`) sets no
  `EMDASH_WS_GATEWAY_LISTEN`, `EMDASH_WS_VAPID_SUBJECT` or `EMDASH_WS_SENTINEL_APP_ID`, and nothing
  reads the `desktop-factory.pub` it writes. An admin does both by hand
  ([Host](../../docs/guide/factory-host.md#set-it-up)).
- The rest is in [known limits](../../docs/guide/factory-limits.md) and `STATUS.md`.

## Test

The rules, services and host parts are unit tested next to the code. The scenarios run the real host
runtime, gateway and desktop parts against fakes. They are heavy, so use the gate, from the repo root:

```sh
node tooling/scripts/gated.mjs pnpm --filter @emdash/emdash-desktop run test:factory
```
