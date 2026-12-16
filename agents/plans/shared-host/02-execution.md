# Execution

The [swarm charter](../../../docs/strategy/01-swarm-charter.md) and
[definition of done](../../../docs/strategy/03-definition-of-done.md) apply, including the three
reviewers, the two-attempt limit and the five-lane cap. This page adds what is specific to this
build.

## Job graph

```mermaid
flowchart LR
  OK[Approval] --> S0[S0 Zephyr spike]
  OK --> C0[C0 Contracts]
  S0 --> A[A Host service and release]
  C0 --> A
  C0 --> B[B Catalog runtime]
  C0 --> C[C Desktop catalog sync]
  C0 --> D[D Shared sessions, host]
  C0 --> G[G Machines and SSH trust]
  C0 --> E[E Shared sessions, UI]
  C0 --> F[F Shared task operations]
  A & B & C & D & E & F & G --> I[I Integration]
  I --> R[R Release and cut-over]
  R --> M[M Phone client, held]
```

**Wave 0:** S0 and C0. They can run together; only S0 needs the user.
**Wave 1:** A, B, C, D, G in parallel. Start E and F as slots free up. Neither waits for another
lane's code, because C0 supplies fakes.
**Wave 2:** I. **Wave 3:** R. **Wave 4:** M, only after separate approval.

| Job | Title | Model | Tier | Depends on |
|---|---|---|---|---|
| S0 | Prove WSL hosting on Zephyr | Opus + user | high | approval |
| C0 | Contracts, fakes and wiring | Opus | high | approval |
| A-01 | Fix install root and default paths | Sonnet | high | C0 |
| A-02 | `service` command and lifecycle delegation | Opus | high | S0, A-01 |
| A-03 | Publish workflow for server artifacts | Opus | critical | A-01 |
| A-04 | Windows and WSL setup scripts | Opus | high | S0, A-02 |
| B-01 | Catalog persistence and mutations | Opus | high | C0 |
| B-02 | Live snapshot and client count | Sonnet | standard | B-01 |
| C-01 | Mirror schema and snapshot apply | Opus | high | C0 |
| C-02 | First import and project id merge | Opus | high | C-01 |
| C-03 | Gateway and sync service | Opus | high | C-01 |
| D-01 | Size fix, shared identity, start mutex | Opus | high | C0 |
| D-02 | Session control in both runtimes | Opus | high | D-01 |
| D-03 | Persistence: lifetime and hooks | Opus | high | D-01 |
| D-04 | Chat attach keeps shared config | Opus | high | C0 |
| E-01 | Controller and viewer rendering | Opus | high | C0 |
| E-02 | Image upload to a remote host | Opus | high | E-01 |
| F-01 | Task and conversation operations | Opus | high | C0 |
| F-02 | Terminal operations | Sonnet | high | C0 |
| F-03 | Project operations and safe teardown | Opus | high | C0 |
| G-01 | SSH host-key trust | Opus | high | C0 |
| G-02 | Connected-client warnings and status | Sonnet | standard | C0 |
| I-01 | Two-client integration harness | Opus | high | B, C, D, F |
| I-02 | Scenario suite X1–X14 and fixes | Opus | high | all of A–G, I-01 |
| R-01 | Publish the server, then the app | **User go** | critical | I-02 |
| R-02 | Move Zephyr and both computers over | **User** | high | R-01 |
| R-03 | User guide and architecture docs | Sonnet | low | I-02 |
| M-* | Phone client | Opus | critical | R-02, approval |

## File ownership

`C` = `packages/core/src`, `D` = `apps/emdash-desktop/src`, `F` = `D/core/features`,
`WS` = `apps/workspace-server`. A lane edits only its own paths.

| Path | Owner |
|---|---|
| `WS/install.sh`, `WS/scripts/`, `WS/src/daemon/`, `WS/src/index.ts`, `WS/host-setup/` *(new)*, `WS/docs/` | A |
| `.github/workflows/release-workspace-server.yml` *(new)* | A |
| `C/runtimes/catalog/node/`, `WS/src/wire/`, `WS/src/api/controller.ts` | B |
| `F/host-catalog/`, `D/core/services/app-db/node/schema.ts`, `apps/emdash-desktop/drizzle/`, `D/main/bootstrap/boot/phases/services.ts` | C |
| `C/runtimes/{terminals,tui-agents,acp}/node/`, `C/services/pty/` | D |
| `WS/src/gateway/workspace-workers.ts`: terminal and TUI worker blocks only | D |
| `F/terminals/{browser,api/browser,contributions}/`, `F/conversations/{browser,api/browser}/` | E |
| `F/tasks/`, `F/projects/`, `F/terminals/node/`, `F/conversations/node/` except `sync/` | F |
| `D/core/services/{ssh,hosts}/`, `F/machines/` | G |
| `agents/architecture/`, `docs/guide/` | R |

**Frozen after C0:** `C/runtimes/catalog/api/`, `C/primitives/session-control/`,
`C/runtimes/{terminals,tui-agents}/api/`, `C/workspace-server/`, `F/host-catalog/api/`.

**Known overlaps, settled here:**

- C-02 needs to move project ids across tables. It writes that transaction inside `F/host-catalog/`, not
  in another slice.
- E and F both work in the terminals slice, split at `node/`.
- F edits `F/conversations/node/tui-conversation-provider.ts`, which is security-sensitive, only if
  it must. D's host-side identity rule should make that unnecessary.
- E-02 needs an upload procedure. C0 defines it, D implements it.
- `docs/UPSTREAM-PATCHES.md`: each PR adds one new section. On conflict keep both and renumber
  yours to the next free number.

## Swarm rules for this build

1. Work on branch `shared-host/<lane>` in the worktree you were given, cut from
   `ninebrains/sync-gjlth` (the integration branch). Commit with `git commit -s`. The orchestrator merges lanes locally.
   Do not push or open PRs.
2. Before relying on a path or line from these docs, open it. They were written against `578fe5357`.
3. Everything merges **dark**. Behavior changes only when `supportsSharedHost` is true, except for
   bug fixes that help everyone (A-01, the size fix in D-01, G-01).
4. Until I-02 passes, do not publish a server advertising 9.1.0.
5. Local projects must behave exactly as before. Every lane includes a test for that where its code
   is shared.
6. Never run tests or experiments against Zephyr, a real `~/.ninebrains`, or the user's app
   database. Use temp directories and `EMDASH_DB_FILE`. Only S0 and R-02 touch Zephyr, with the user.
7. Do not push, dispatch release workflows, publish, apply `security-reviewed`, or merge. Those are the
   user's.
8. Read the matching `agents/risky-areas/` page before touching database, PTY or SSH code.

**Stop and ask** when a frozen contract seems wrong, when a change would weaken quoting, path
checks, env allowlists or redaction, or when S0 disproves an assumption.

## End-to-end acceptance

Desktops **W** and **M** connect to one server. I-02 automates X1–X12 with two real clients and
temporary data. X13 and X14 need Zephyr and belong to R-02.

| # | Scenario | Must hold |
|---|---|---|
| X1 | W creates a task with an agent | It appears on M with the same ids, without a refresh |
| X2 | M opens W's running agent | Same process id; earlier output visible; no second agent |
| X3 | M opens W's shell terminal | Same process id and name |
| X4 | W quits for longer than 5 minutes | Agent and shell still run; M can type in both |
| X5 | Different window sizes, M takes control | One resize to M's size; W shows that size; no resize loop |
| X6 | A program sends a cursor-position query | Exactly one reply reaches it |
| X7 | W renames a task while M pins it | Both changes survive |
| X8 | M deletes a task | It goes on W; W issues no host action; a late create with that id is refused |
| X9 | W and M had each added the same repo before upgrading | One project remains with both sets of tasks |
| X10 | Server restarts with empty catalog data | Neither desktop loses rows; both import again |
| X11 | Server restarts normally | tmux sessions keep their process ids; agent status still updates |
| X12 | Older server, newer desktop, and the reverse | Works as it does today; no errors |
| X13 | Zephyr reboots with nobody signed in | Reachable without touching it; tasks listed; agents resumable |
| X14 | Real day of use across both computers | No duplicate agent, lost task or unexplained kill |

## Cut-over (R-02)

1. Back up `emdash4.db` on both computers. Once the server has a catalog, also copy its `catalog.db`:
   nothing backs it up ([how](../../../docs/zephyr-host.md#back-up-the-shared-lists)).
2. Set up Zephyr with lane A's scripts. Log in to git, Claude and Codex inside WSL.
3. Update both desktop apps **before** updating the server.
4. Add Zephyr as a machine on each computer and confirm the host key matches.
5. Run X1–X5 by hand, then X13.

**Roll back:** switch to the earlier server version with `install.sh --version` and
`systemctl --user restart`, not with `setup-wsl.sh`
([steps](../../../docs/zephyr-host.md#go-back-to-an-earlier-server)). Desktops see no catalog and return to their own
rows, which are still present. Changes made by the other computer remain as of the last sync.
