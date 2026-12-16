# Build status

Built on `ninebrains/sync-gjlth` and merged to `main` in #203, 2026-12-16. The workspace server is not
published, and Zephyr is not set up yet. The phone client (lane M) is held.

## Checked

Against `origin/main` at `578fe5357`. Commits after the one named changed no code the check covers.

| Check | Commit | Result |
|---|---|---|
| Scenarios X1 to X12, two desktops on one real server (Linux) | `b293b7d2e` | 20/20 in 3 runs; 20/20 in 2 runs through real OpenSSH |
| X4 with both desktops away for 330 s, real OpenSSH | `98babc745` | pass |
| `origin/main` desktop code against the new server | `98babc745` | pass |
| Desktop suites except browser (Windows) | `197f9a5d4` | every failure is also on `main` |
| Desktop browser project, 3 runs | `28c185a1f` | 2 clean; 3 timeouts in the first, also seen on `main` |
| `packages/wire`, `packages/core` (Windows) | `28c185a1f` | wire clean; core has 5 failures not in main's run, in code this branch does not change |
| `workspace-server` | `98babc745` (Linux), `197f9a5d4` (Windows) | Linux clean; Windows has the same 8 failures as `main` |
| Packaged server in WSL: build, install, restart, update and back, backup and restore | `a244ecf24` | pass; project, task, host id and tmux process survive. `sudo`, the package step and lingering were simulated |
| Desktop app built and launched, local-only project, four lanes (Linux) | `ddaf0e81a` | `e2e/lanes-smoke.e2e.mjs` passes, with git 2.44 or newer |
| Two real desktop apps on one server (Linux, real OpenSSH, fake agent) | `ddaf0e81a` | pass: same project, agent session and terminal; takeover both ways; resize; one app quitting |
| Typecheck, lint | `197f9a5d4` | typecheck clean; lint has the same 6 Windows failures as `main` |

The desktops in the two-desktop suite run the real main-process code, but React, the DOM renderer,
local workers and view state are stubbed.

## Not checked

- X13 and X14, and anything else on Zephyr or a Mac.
- The `shared-host` CI job and the release workflow on GitHub. That CI job skips X9 and X12, because
  it has no server build from before protocol 9.1.
- A packaged desktop build, and the app with these changes on Windows or macOS.
- A real agent in a session shared by two apps, and WebGL terminal drawing there.
- Keep-alive before Windows sign-in, lingering at boot, Tailscale inside WSL, arm64 builds.
- By a person: readability of scaled sessions, pasting real screenshots, IME input.

## Known limits

- **Leftover worktree.** `deleteTask.ts` decides whether another task uses a worktree from this
  computer's own copy. If the other computer deleted its task moments earlier, "delete worktree"
  skips the removal without saying so. Nothing is lost. A fix could let the host decide.
- **Lost reply while creating a task with a new worktree.** Other computers see the task but cannot
  open it until the computer that created it has reconnected and opened it.
- A damaged catalog stops the whole server, and nothing backs it up automatically. `start` gives up
  before the catalog worker's retries end, so the real reason is only in the daemon log.
- No pull request check builds the desktop app by default. A build failure on this branch passed
  every test and was found only by building the app by hand.
- Just after connecting, the machine page says "Other connected computers: unknown" for up to 10 s.
- After a computer quits, its name stays in the control bar until someone else takes over.
- `connectedClients` counts connections, not computers.
- A jump host that OpenSSH resolves but nobody has trusted is trusted on first use. One that cannot
  be resolved needs a trusted key.
- Server canary releases could push desktop releases out of the updater's 10-release window.
- Restore limits are in [ADR 0009](../../../docs/adr/0009-host-catalog-owns-shared-user-data.md)
  and `docs/zephyr-host.md`.
