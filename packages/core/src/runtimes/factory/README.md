# Factory runtime

The host factory of the [software-factory plan](../../../../../agents/plans/software-factory/01-contracts.md).
`api/` is the frozen contract (§1, §3): schemas, `factoryContract`, ports, the in-memory runtime and
the handshake. It is browser-safe, so the phone PWA and the desktop import it. `testing/` holds the
rules suite every real store must pass unchanged. `node/runtime.ts` composes one service per folder
and does not change when a lane lands.

The §3.1 lifecycle is `api/lifecycle.ts`, written once over an `EscalationStore`: Maps in the fake,
`factory.db` on a host. The audit log is the file `EMDASH_WS_AUDIT_LOG_PATH` names, which must exist
(the host image makes it append-only); without that key it is `<stateDir>/audit/audit.jsonl`. Digest
lines are kept in `factory.db`. Closed requests and digest lines are dropped after 30 days.

| Path | Owner |
| --- | --- |
| `node/escalations/`, `node/audit/`, `node/db.ts` | E-01 |
| `node/delivery/` | E-02 |
| `node/heartbeat/` | E-06 |
| `node/fleet/` (and the digest) | E-07 |
| `node/devices/`, `node/auth/` | N-04 |
| `node/push/` | N-05 |
| `node/secrets/` | P-01 |
| `node/monitor/` | P-02, P-03, P-04 (`rules.ts`, `pipeline.ts`) |
| `node/triage/`, `node/proposals/` | P-04 |
| `node/drafts/` | P-05 |

In `apps/workspace-server/src/`:

| File | Owner |
| --- | --- |
| `factory/main.ts` (process entry, status socket) | C0-C |
| `factory/gateway/` (`index.ts`, a no-op until N-03) | N-03 |
| `commands/factory.ts` | C0-C |
| `commands/authorize-desktop.ts` | N-04 |
| `commands/triage.ts` | P-04 |
| `commands/{backup,restore,upgrade,rollback,doctor}.ts` | O |

An event goes through `node/monitor/rules.ts`, then to the digest or to the queue in
`node/monitor/pipeline.ts`, which asks the triage unit. The factory keeps the caps, the back-off and
the health; the unit (`commands/triage.ts`, uid `nbtriage`) only runs `claude`. After a change of the
pinned CLI, run `node/triage/index.test.ts` with `NB_TRIAGE_CLAUDE` set to its absolute path: it
checks against a local fake API that the CLI still loads no tool.

A `draft` verdict becomes a `draft` escalation in `node/drafts/index.ts`, or a digest line when its
source may not send. `send()` there is the only code that posts. It writes the audit log's `send`
entry before the request and never sends for an event that already has one, so a crash or a rollback
loses a reply rather than repeating it. A reply that did not go out becomes a digest line.

`fleetPauseSchema` (`api/contract.ts`) is the wire copy of the desktop's `factoryPauseSchema`.
