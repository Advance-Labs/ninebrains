# Status

**Stage A in progress.** F10 has not passed. Update this page as jobs merge.
Review rounds 1–7 revisions applied (2026-12-24); see [`00-design.md` → Decisions](00-design.md#decisions).
This page is owned by lane I; R edits the F16–F18 rows and Lucas ticks the gate rows.

| Gate                                                                                                                                                            | State  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| U-1 done (proof: a merged `nb-bot` PR setting this row, with an APPROVED review by `zordhalo`; gates R-A, R-B, R-C and unattended workers, R6-sec-B1, R7-op-B1) | **No** |
| Stage A released                                                                                                                                                | No     |
| Stage B released                                                                                                                                                | No     |
| Stage C released                                                                                                                                                | No     |

## Checked

| Check                                                                                                                                                    | Commit      | Result                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------- |
| Cited paths exist (brain-core dispatch, notifications, automations config, fork flags, sandbox settings, workspace-server host-setup, permission broker) | `683fba892` | Present                                                    |
| No Brain drawer file remains in the desktop app (`brain-drawer*`)                                                                                        | `683fba892` | None found; the Brain UI was removed in M5                 |
| Protocol version                                                                                                                                         | `683fba892` | `9.1.0` (shared host). This plan does not change it (R3-1) |
| Highest SEC number                                                                                                                                       | `683fba892` | SEC-47. This plan starts at SEC-48                         |
| Last `UPSTREAM-PATCHES.md` section                                                                                                                       | `683fba892` | §122                                                       |
| F15, stage A part (rows re-derived on a host clock turn `no_signal` after 60 s; no stall), local gated run                                               | `0af34ec66` | Passed                                                     |
| F10, stage A, local gated run: **not passed**                                                                                                            | `0af34ec66` | 2 scenarios are expected failures (see Known limits)       |
| F1, stage B, offline rows (harness `f1`, `f1-credentials`, `release-guard`, `presence`); live rows open (Not checked) | `9bd59222b` | Passed |
| F3, stage B: real git diffs read and tiered as K-03 does | `9bd59222b` | Passed |
| F5, stage B: intake to one PR marked ready, others only proposals | `9bd59222b` | Passed |
| F6, stage B: one job, archived on close | `9bd59222b` | Passed |
| F7, stage B: **not passed** (red base does not pause) | `f78095122` | Done-when not met; the gap is asserted as it behaves |
| F8, stage B: landing verdicts over K-02's own push | `9bd59222b` | Passed |
| F20, stage B desktop: **not passed** (no proposal Start screen; "Open PR" has no confirm); what exists renders inert in Chromium | `f78095122` | Done-when not met; both gaps are asserted as they behave |
| F22, stage B: the factory only reads, pushes factory branches and opens draft/ready PRs; the six attempts are refused or dismissed by a replay | `f78095122` | Passed against the replay; live is R-B |
| F24, stage B: planted tokens, add-then-delete, held secret, moved tracking ref | `9bd59222b` | Passed |

## Not checked

- Stage B ran locally only, with a fake GitHub and a scripted `claude -p`. No real agent, ruleset,
  Electron app or packaged build. The harness composes the slices itself, so the `FACTORY_ENABLED`
  wiring in `create-ninebrains-services.ts` and `create-intake.ts` is not exercised.
- F22: what the real GitHub refuses the builder PAT. The harness replays it: merge, own approval
  and dismissal from S0-a A6 (docs only); push to `main`, `v*` tag and release asset from the U-1
  settings, which S0-a did not test. R-B confirms on the real repository.
- F7: the 2 h sleep and 40 min slot wait are `factory-run.test.ts` with fake clocks, not a real
  suspend or CLI gate slot. A crash that orphans a real `claude -p`, and a real auto-update.
- F1: inspector and Node REPL attempts against a release build (`kill -USR1`,
  `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`), and every row `f1-credentials.test.ts` lists as todo.
- Web Push to an installed iOS PWA served through `tailscale serve` (S0-b).
- WebAuthn platform authenticators with an RP ID on `*.ts.net` (S0-b).
- launchd `AbandonProcessGroup` keeping tmux alive across a server restart (S0-c).
- Whether any lane type can read the operator's GitHub token today (H-05 tests it).
- `gated.mjs` lives only in `~/.claude/gate/` and open PR #179; H-06 brings it into the repo.
- PR #210 (`origin/docs/cloud-host`, cloud-init seed) is not merged. O-01 builds on it.
- Whether the builder PAT can read a collaborator's live permission (S0-a, A13).
- Whether delegated push-protection bypass is available on the Free plan (S0-a, A14).
- Which `release.yml` jobs read secrets and need `environment: release` (S0-a, for U-1 step 9b).
- Share of attended prompts from ACP vs Claude TUI (S0-b, R5-9).
- Whether `tailscale serve` proxies to a Unix socket, and whether the node's ephemeral flag is
  readable from the host (S0-b, A10, A12).
- Whether GitHub's Update branch dismisses an approval under the `main` ruleset (S0-a, A6).
- F10 and F15 stage A in CI (the harness was run locally only).
- F15's "waiting for the desktop" text, pushes and `desktop_offline` digest line (I-C).
- H-05 F1, ran offline against fakes (`src/main/f1-credentials.test.ts`): Brain attended (Claude
  and Codex), plain task (Claude and Codex), factory-dispatched, unattended and reviewer
  (`git credential fill`, `gh auth token`, MCP servers, secret paths and `~/.ssh` in the lane
  settings); ACP (refused). The lane settings were asserted, not run in Claude Code's sandbox.
- H-05, git over the `dev` key inside the live lane sandbox (with Claude Code's network proxy).
- H-05, live PAT scopes: a push touching `.github/workflows/` and a tag push are refused (U-1, I-B).
- H-05, `ssh -o BatchMode=yes` to zephyr and host `admin` from every lane type (Lucas, U-1 step 10).
- H-05, a throwaway keychain item, `nb-bot` web sessions and classic or `workflow`-scoped tokens in
  browser profiles and the keychain (R5-2; I-B after U-1).
- H-05, no non-ninebrains or Codex lane can approve a ninebrains PR (R4-4; I-B after U-1 step 5).
- H-05, host lane types in the two-user container (I-B with O).
- H-05, nothing sets `LaunchTarget.factoryDispatched` yet. The job that adds factory dispatch (J) must
  set it; a PTY lane only blanks tokens, so the full SEC-13 env allowlist needs that job to run
  dispatched work through `buildUnattendedEnv`.

## Known limits

- H-05, automations are off while the factory is on. A deployment already stored on a remote host
  before the flag flip keeps its schedule there until it is saved again.
- H-05, a tmux agent session gets the `gh` limits through `new-session -e`, so a configured PAT shows
  briefly in the tmux client's argv. It needs tmux 3.2 or later; older tmux fails to start the session.
- **C11 is open; H-10 is not done.** Release builds keep the `runAsNode` fuse on, so any same-user
  process, an unsandboxed agent lane included, can run `ELECTRON_RUN_AS_NODE=1 <app binary> -e <js>`
  under the app's code identity. It can likely read the safeStorage Keychain item and decrypt
  `app_secrets` (builder PAT, factory key); this has not been tested. Do not treat keys or PATs as
  protected from same-user code. Owner: H-11. Shipping any stage with this gap needs Lucas's decision
  (not made).
- On best-effort hosts (macOS launchd, WSL) the factory runs as the same user as the agents (SEC-55
  holds only on the reference VM image).
- Synced passkeys: any of Lucas's Apple devices signed in to the same iCloud Keychain can approve.
- Attended Codex lanes have no sandbox (C4): they can use anything the macOS user holds. After U-1
  that is the per-repo PATs and the `dev` SSH key, not an admin identity: GitHub admin lives on a
  separate macOS user or device, and every SSH key that reaches Zephyr or host `admin` needs a touch
  or a passphrase not in the agent.
- C2 (attended lanes receive the operator OAuth token) is closed by U-1 (app grant revoked,
  per-project PATs); H-05 adds the tests in wave B0.
- The work PAT: agents in other repos (buildcode, private, no rulesets on a Free org) can still
  push and open PRs as Lucas there, as today. It cannot reach ninebrains.
- Lucas's Linear MCP is reachable from agent sessions, so Linear labels confer no trust: every Linear
  issue is a proposal (R4-9).
- The desktop reaches the factory over the tailnet gateway; no factory traffic passes the `dev`-owned
  workspace server.
- Only `catalog.db` is backed up, to Zephyr's shared folder on the same physical disk as `nb-host`; a
  disk failure loses both. `factory.db` is never backed up: after a rebuild it starts empty, devices
  re-pair and cursors start at now (R5-11).
- Zephyr runs Windows 10 Home: out of mainstream support, and forced reboots stop the VM until the
  S4U Task Scheduler task restarts it at boot (the dead-man emails if it does not). If the tailnet is
  down, `ssh nb-host-admin` (forward 2228, ProxyJump zephyr) is the way in.
- `nb-host`'s VDIs are not encrypted at rest; Zephyr also runs the CI runner VMs, so Zephyr's admin
  holds every host secret (SEC-55).
- `nbfactory` serves the PWA's code: a compromised host can show the phone one payload and ask it to
  sign another request the desktop really published (SEC-51 residual risk 1).
- Pairing assumes the host is not compromised at pair time: a compromised host serving the pairing
  page can pin a phone key it holds (SEC-51 residual risk 2, R5-14).
- The pre-push check is advisory: a session runs it on itself, so it catches honest mistakes only.
  The runtime control is U-1 (nothing above the builder PAT on the agent user, plus the ruleset).
- Until U-1 the supervised build sessions can reach what Lucas's daily sessions reach today (admin
  `gh`, the app's OAuth grant, release secrets from a pushed branch). Accepted (R6-sec-B1).
- The Sentinel App's Issues write on its selected repos could edit, label or close issues if the host
  were compromised; a bot edit only demotes a trusted job (SEC-54).
- F10: an `elicitation_dialog` shows as "your turn" in Ready for review and notifies nobody.
  `parseClaudeNotification` ignores `notification_type`. Follow-up job for the provider owner.
- F10: a stall or a pending ACP permission from E-05 reaches no Mission Control row. Nothing
  subscribes to `escalationsContract.localSignals` or writes the renderer's `localSignals` maps.
  Follow-up job for V-01 or E-05. R-A must not treat I-A as done until both are fixed.
- With `FACTORY_ENABLED` on, Chat UI (ACP) sessions are refused in every project, existing ones too:
  no credential, token or MCP limit reaches that runtime.
- With `FACTORY_ENABLED` on, agent sessions see `gh` as logged out unless their env already holds a
  fine-grained PAT. A lane can still read the keychain directly where nothing sandboxes it (U-1).
- Sandboxed lanes read one SSH key, `~/.ssh/ninebrains_dev` (or `NINEBRAINS_DEV_SSH_KEY`). Without
  that file, git over SSH fails in attended lanes (Lucas, U-1 step 10).
- F7: a red base does not pause dispatch, so stage B's Done-when is not met. Intake creates jobs
  with no `job.baseBranch`, which J-02 requires, and `create-ninebrains-services.ts` passes no
  `baseCi`. Follow-up jobs: J sets `job.baseBranch` at intake, K passes `sync.baseCi`.
- F20: no desktop screen shows a proposal's body or calls `intake.startProposal`, and "Open PR"
  (`mission-control/browser/row-chips.tsx`) opens the synced https URL with no confirm (R4-2).
  Follow-up jobs for V, both.
