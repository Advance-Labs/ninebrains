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
  `hostId` matches, the first import has finished, and the host confirms the deletion. This extends
  ADR 0001's positive-assertion rule. The confirmation is an `importBatch` of the missing rows: the
  host lists those it has a tombstone for and takes back the rest, so a catalog restored from an
  older backup regains what it lost instead of deleting it everywhere. Deletions made after that
  backup come back, on every desktop, because their tombstones are lost with the rest.
- Applying a remote deletion never performs a host action. Only the desktop where the user
  confirmed the deletion does.
- Hosts without the catalog keep today's behavior, gated on `agreedMinor`.
- **Accepted limitation: edits made during a server downgrade can be lost.** While a host that was
  shared runs a server without the catalog, desktops write their own rows only. After the upgrade,
  rows the host has never seen are uploaded, but for a row it already has, the host's copy wins:
  renames, statuses, pins and archive marks made meanwhile go back to their earlier values, and rows
  deleted meanwhile return. Merging them would need per-field change times on every desktop, which a
  rare, operator-initiated downgrade does not justify. Avoid editing shared tasks until the host is
  upgraded again.
- Unattended cleanup never deletes shared tasks. A desktop's retention setting covers only tasks on
  hosts that are not shared.
- The host now holds user-authored names and linked issues, so backups of it matter more.
