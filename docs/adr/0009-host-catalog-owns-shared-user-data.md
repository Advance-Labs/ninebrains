# A host catalog owns shared project and task data

**Status: accepted 2026-12-16 under delegated authority**, as part of
[`agents/plans/shared-host/`](../../agents/plans/shared-host/README.md). It takes effect when that
build merges.

Projects, tasks and terminal names live in each desktop's SQLite, so a second desktop connected to
the same host sees its worktrees and conversations but not the tasks that organise them. We decided
that **for projects on a remote host, the host owns this data** in a new `catalog` runtime, and each
desktop keeps a mirror. Local projects are unchanged: desktop SQLite remains their authority.

This amends `agents/architecture/state-ownership.md`, which lists project and task as desktop
entities. It also narrows ADR 0005's position that rich client data stays out of host records: the
workspace registry still carries none, and the catalog is a separate store for it. ADR 0001's
rejection of spec/status convergence and ADR 0002's single-writer rule both stand.

## Considered options

- **Add names and task ids to the workspace and conversation records.** Rejected: one task can have
  several conversations, and tasks exist without a worktree. It also mixes user data with observed
  facts, which ADR 0001 separates.
- **Replicate between desktops.** Rejected: they are rarely online together and it needs conflict
  merging.
- **Let each desktop name discovered worktrees itself.** Rejected: ids would still differ, and
  terminal and tmux identity depend on them.

## Consequences

- Creating, editing and deleting shared entities fails fast while the host is unreachable.
- Deleted ids keep a host tombstone. Absence from a snapshot deletes mirror rows only when the
  `hostId` matches and the first import has finished. This extends ADR 0001's positive-assertion
  rule.
- Applying a remote deletion never performs a host action. Only the desktop where the user
  confirmed the deletion does.
- Hosts without the catalog keep today's behavior, gated on `agreedMinor`.
- The host now holds user-authored names and linked issues, so backups of it matter more.
