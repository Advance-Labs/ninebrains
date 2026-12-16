# Plan: one shared host, several computers (and later a phone)

**Status: built, not released.** See [`STATUS.md`](STATUS.md) for what was checked and what was not.
On 2026-12-16 the user asked for the full build and delegated the open
decisions below. They have not reviewed them one by one, so treat each as reversible.

Written 2026-12-16 against `main` at `578fe5357`.

Target behavior: agents and terminals run on one always-on machine (Zephyr). The user starts a
task on the Windows desktop, sits down at the Mac, and finds the same project, task, conversation
and terminals, live, with scrollback. Closing either computer stops nothing.

| Page | Use it for |
|---|---|
| [`00-design.md`](00-design.md) | What we are building, why, the approaches considered, behavior rules, security |
| [`01-contracts.md`](01-contracts.md) | The exact shared types. Frozen once job C0 merges |
| [`02-execution.md`](02-execution.md) | Job graph, file ownership, swarm rules, end-to-end acceptance |
| [`briefs/`](briefs/) | One dispatch brief per lane, plus the orchestrator |
| [ADR 0009](../../../docs/adr/0009-host-catalog-owns-shared-user-data.md) | The ownership change this plan depends on |

## Decisions

Chosen by the user: **everything runs on one always-on host**, with a phone client as a possible
later step. The rest are our calls.

| # | Decision | Consequence |
|---|---|---|
| 1 | Zephyr hosts through **WSL2 Ubuntu**, which joins the tailnet as its own machine | Repos and agent logins live in Linux. Native Windows builds cannot run there |
| 2 | Every connected computer sees **all** projects on Zephyr | No per-computer selection, except "Remove from this computer" |
| 3 | **One computer drives a terminal at a time.** Typing or clicking in it takes over | The other sees it live, scaled to the driver's size |
| 4 | Shared edits **need Zephyr online**. Nothing is queued | Offline, the list stays readable but rename, create and delete are disabled |
| 5 | Archive and delete apply **everywhere** | Deleting a task on the Mac removes it from the Windows PC too |
| 6 | **Brain jobs and lanes stay local** in this build | They already refuse SSH projects. Making them remote is a separate project |
| 7 | The phone client is a **web app over Tailscale**, held until the desktop build works | Lane M needs its own approval and security review |

## Relationship to other plans

- [`cross-machine-handoff.md`](../cross-machine-handoff.md) moves a *paused* task between machines.
  It named this model a non-goal and a larger project. Both can exist: handoff is still the way to
  move a local task onto Zephyr.
- [`detached-sessions.md`](../detached-sessions.md) supplies the tmux behavior this plan relies on.
- `docs/strategy/00-north-star.md` rules out a hosted agent cloud. This is the user's own machine,
  with no service run by us, so it stays inside that rule.
