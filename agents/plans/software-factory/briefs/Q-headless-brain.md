# Q: headless Brain on the host (held)

**Do not start** until R-C is done and Lucas says go. It moves the Brain's single DB opener (SEC-01),
unattended runs and gates out of Electron, which touches every high-risk area and reverses
shared-host decision 6.

**Owns (when started):** `packages/brain-host/` _(new)_, `docs/adr/0010-*.md` _(new)_, and a worker
entry in `apps/workspace-server/src/gateway/`. **Heavy:** yes. **Tier:** critical.

| Job  | Scope                                                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q-00 | ADR 0010 and a spike from `docs/plans/brain-headless-cli.md`: which of `exec-runs`, `gates`, `lanes` move into `packages/`, and how SEC-01, SEC-11, SEC-32 hold without Electron |
| Q-01 | Move the run supervisor, argv guard and sandbox settings into a package with no Electron imports; desktop keeps working through them                                             |
| Q-02 | Brain host worker: owns `brain.db` on the host, endpoint on a Unix socket, user role over the workspace-server connection                                                        |
| Q-03 | Desktop switches to the host Brain when the host is configured and the user opts in; local Brain stays the default                                                               |
| Q-04 | Migration of open jobs from the desktop Brain to the host Brain, and back                                                                                                        |

**Done when (Q-00 only):** the ADR names the moved modules, the security entries each one relies on,
and a test plan; Lucas approves it.
