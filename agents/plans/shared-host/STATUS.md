# Build status

Paused 2026-12-16 when the usage limit was reached. Integration branch: `ninebrains/sync-gjlth`.
Nothing is pushed or published, and Zephyr has not been touched.

| Lane | State | Where |
|---|---|---|
| C0 contracts, A host, B catalog storage, G SSH trust | Merged. Each lane ran its own tests; the combined branch has not been tested | integration branch |
| C desktop sync | **Unfinished**, stopped mid-edit | `shared-host/c`, `C:\Users\krawc\nb-sh\c` |
| D shared sessions, host | **Unfinished**, was about to test on Linux | `shared-host/d`, `C:\Users\krawc\nb-sh\d` |
| E shared sessions, app | **Unfinished**, was checking its build | `shared-host/e`, `C:\Users\krawc\nb-sh\e` |
| F operations | **Unfinished**, project operations not started | `shared-host/f`, `C:\Users\krawc\nb-sh\f` |
| I integration, reviewers, R release | Not started | |
| M phone | Held | |

The last commit on C, D, E and F is an unverified WIP snapshot. Review it before building on it.

## To resume

1. Re-dispatch C, D, E and F with their briefs, in their existing worktrees, starting from the WIP.
   F needs C's gateway composition point and hide-project function.
2. Merge each with `sh /c/Users/krawc/nb-sh/merge.sh <lane>`. It renumbers the patch log and stops
   on any other conflict.
3. Run lane I, then the three reviewers on one revision.

## Carry forward

- A damaged catalog stops the whole server. `start` gives up after 5 seconds, before the catalog
  worker's 10 seconds of retries end, so the real reason appears only in the daemon log.
- `connectedClients` counts sockets, not computers.
- Unknown SSH jump hosts are now trusted on first use; before, they were refused. Review this.
- `ssh2` socket forwarding into WSL was denied by a non-root test `sshd`. Prove it against a normal
  `sshd` before relying on it.
- The complete packaged server has not been run with the catalog's SQLite storage.
- Server canary releases could push desktop updates out of the updater's 10-release window.
- Database tests need `better-sqlite3` for Node ABI 137. Delete the old `.node` file first, because
  pnpm hardlinks it from a shared store.
