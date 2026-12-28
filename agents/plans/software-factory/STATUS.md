# Status

**Stage C integrated on `sf/i-c`; no stage is released.** F20's "Open PR" confirm (B) has not
passed. F16–F18 (R-C) are Lucas's. Update this page as jobs merge.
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
| F10, stage A, local gated run                                                                                                                            | `de4e885e7` | Passed                                                     |
| F1, stage B, offline rows (harness `f1`, `f1-credentials`, `release-guard`, `presence`); live rows open (Not checked) | `9bd59222b` | Passed |
| F3, stage B: real git diffs read and tiered as K-03 does | `9bd59222b` | Passed |
| F5, stage B: intake to one PR marked ready, others only proposals | `9bd59222b` | Passed |
| F6, stage B: one job, archived on close | `9bd59222b` | Passed |
| F7, stage B, with a base already red when the issue is filed and an issue withdrawn during a Pause or a restart | local merge of `sf/j-02`, `sf/j-03`, `sf/k-01`, `sf/k-03`, `sf/v-04` | Passed |
| F8, stage B: landing verdicts over K-02's own push | `9bd59222b` | Passed |
| F20, stage B desktop: **not passed** ("Open PR" has no confirm); what exists renders inert in Chromium | `f78095122` | Done-when not met; the gap is asserted as it behaves |
| F22, stage B: the factory only reads, pushes factory branches and opens draft/ready PRs; the six attempts are refused or dismissed by a replay | `f78095122` | Passed against the replay; live is R-B |
| F24, stage B: planted tokens, add-then-delete, held secret, moved tracking ref | `9bd59222b` | Passed |
| F1, stage C host rows, in the container: `dev` reads no factory or triage file, no GitHub login on the host (with a planted one as control) | `9bda7e500` | Passed |
| F9: a real ACP request answered from the phone, by a software passkey and by the built app in Chromium; changed input, restart, bad signatures, expiry, desktop away | `6173d81f0` | Passed |
| F11: every push of every stage C scenario is decrypted and must match `pushPayloadSchema` exactly, or the scenario fails; the weekly test push is sent and its missing ack alarms. Quiet hours are in F19 | `9bda7e500` | Passed |
| F10, stage C: a permission prompt or an elicitation dialog reaches the phone once, with nothing to answer; idle and finished sessions do not | `9bda7e500`, dialog `de4e885e7` | Passed |
| F9 in the app: a chat started through the conversations controller, with the terminal limits on its agent process (fake agent), answered from the phone; refused without limits (harness `f9-app`) | `de4e885e7` | Passed |
| The real Claude ACP adapter passes the MCP and plugin limits to `claude` (a script), in new and loaded sessions | `de4e885e7` | Passed |
| Host attached, replaced or removed while the app runs: intake (Pause in both directions, fail closed) and Mission Control follow it | `9bda7e500` | Passed |
| F12: gateway and pairing refusals; in the container, `dev` on loopback, the sockets, port 844 and packet capture; in Chromium, a page of another origin | `6173d81f0`, container `9a62c8afc` | Passed |
| F13, F14: monitor against fake GitHub, Slack and Linear with a scripted triage CLI; sends only as the bot, only after an approval, once | `6173d81f0` | Passed |
| F15, host part: 30 minutes without the desktop | `6173d81f0` | Passed |
| Version handshake: a newer or older host is refused by the desktop and the phone | `6173d81f0` | Passed |
| F19: the scripted day ends with 2 pushes and 16 digest subjects. The app and the phone fold them to 15 lines; their browser tests count the lines on screen with 20 and 16 made-up subjects, not with this day | `9bda7e500` | Passed |
| F20, phone part: hostile text is inert in the built app and nothing leaves the host's origin; an input longer than the screen cannot be allowed. Hash mismatch: `apps/mobile` browser tests | `6173d81f0` | Passed |
| F21, in the container: upgrade, rollback, newer schema, wrong and missing hash. `--tools` with a CLI that loads or runs a tool: `host-upgrade.test.ts` | `9a62c8afc` | Passed |
| F21b: automatic rollback after a migration, its report of the lost window, catalog backup and restore (container); in the harness, a restored old `factory.db` whose open drafts are expired by the real factory start and never sent again, and an empty `factory.db` after a draft was sent | `9bda7e500`, container included | Passed |
| F23, with a scripted CLI: no tool, connector or secret reaches it, and uid `nbtriage` is refused by the files | `6173d81f0` | Passed |
| F25: `/fail` and one host request after two checks of a full root (fake probe); in the container, with `/tmp` full the factory starts and `authorize-desktop` writes `factory.db` and the audit log; without the state disk neither unit starts and nothing is written on the root filesystem | `9bda7e500`, container included | Passed |
| After merging the later heads of every `sf/*` lane, S0-a and PR #245, on Lucas's Mac at a load average of about 5 to 10: the whole harness twice (99 scenarios pass, 2 are the expected failures above) and its two F20 browser files; all tests of `packages/core` (2557), `apps/workspace-server` (275, 11 skipped) and `apps/mobile` (124); the desktop tests that depend on a changed file (`vitest --changed`: 285, 4 skipped, 7 todo); typecheck, lint and format of those four projects | `4af7eb185`, mobile `2ffd6cde1` | Passed |
| F1, F12, F21, F21b, F23, F25 in the container again, with O-06's new upgrade order (the factory and triage must stay up before `dev`'s server starts) | `4af7eb185` | Passed, all 61 checks |
| R-03: eight guide pages in `docs/guide/` and `agents/architecture/factory-runtime.md`, read against the source; links, anchors, paths and command names checked | `sf/r-03` | Written. No row of the runbook was tried on a host |

## Not checked

- Stage C ran on Lucas's Mac only, under the gate. Everything but `phone-app.test.ts` and the container
  also passes with `CI=1` there; no CI run has happened. CI runs neither of those two: the browser one
  is skipped, and the container is a script (`tooling/factory-harness/container/run.sh`, about 3
  minutes, needs Docker).
- A steady run of the whole harness on a loaded machine. In an earlier series, at a load average of 50 to
  113, most scenario files of every stage failed, and those errors were not kept. The cause of the
  separate `f24` and `f7` failures is fixed (a race in landing, `landing-git.ts`; see its test). Since then
  6 of 6 runs passed, at a load average of about 6 to 13.
- F25: Pause pressed while the root disk is full. A state disk that is gone is not reported by `/fail`: the
  factory that would send it does not run, so the check goes red by the missing ping, which only F17
  shows. The scenario text in `02-execution.md` says `/fail`.
- F11: that tapping a push opens its item on a real phone, and what iOS shows on the lock screen.
- F21b: open and sent drafts through a real `upgrade` in the container. There the database is empty; the
  harness restores an old copy with the same functions.
- The container has the shipped units, users and this checkout's server, but no Tailscale, no firewall,
  no cloud-init and arm64 only. The VM itself is O-01's `boot-test.sh`, not run again here.
- F23 with the real Claude CLI and a real injected prompt. The CLI in the scenario is a script that
  tries to open the files. `upgrade --tools` probes the real one on the host (R-C).
- F12's `tcpdump` was tried as the packet socket it opens. F25 filled `/tmp`, not the container's root,
  which is the computer's own disk; the reaction to a full root is tested with a fake probe.
- F16–F18: by hand, in `apps/emdash-desktop/tooling/factory-harness/f16-f18-manual.md`.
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
- Whether the builder PAT can read a collaborator's live permission. The docs say yes (S0-a, A13); not
  tried with a real PAT.
- That the builder PAT can bypass push protection through the REST API, as the docs say (S0-a, A14:
  delegated bypass is not available on the Free plan). Not tried live; U-1 step 9 and C21 need the
  change that A14 lists.
- Share of attended prompts from ACP vs Claude TUI (S0-b, R5-9).
- Whether `tailscale serve` proxies to a Unix socket, and whether the node's ephemeral flag is
  readable from the host (S0-b, A10, A12).
- GitHub's Update branch dismisses an approval, by the docs (S0-a, A6). Not tried under the `main`
  ruleset.
- F10 and F15 stage A in CI (the harness was run locally only).
- H-05 F1, ran offline against fakes (`src/main/f1-credentials.test.ts`): Brain attended (Claude
  and Codex), plain task (Claude and Codex), factory-dispatched, unattended and reviewer
  (`git credential fill`, `gh auth token`, MCP servers, secret paths and `~/.ssh` in the lane
  settings); ACP (`gh`, git, MCP servers, refusals). The lane settings were asserted, not run in
  Claude Code's sandbox.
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
- With `FACTORY_ENABLED` on, a Chat UI (ACP) session starts only with the limits of an attended
  terminal session. It is refused on another host, in the task of an automation or a factory job, for
  a provider with extra CLI arguments, and when its limits cannot be resolved.
- With `FACTORY_ENABLED` on, agent sessions see `gh` as logged out unless their env already holds a
  fine-grained PAT. A lane can still read the keychain directly where nothing sandboxes it (U-1).
- Sandboxed lanes read one SSH key, `~/.ssh/ninebrains_dev` (or `NINEBRAINS_DEV_SSH_KEY`). Without
  that file, git over SSH fails in attended lanes (Lucas, U-1 step 10).
- F20: "Open PR" (`mission-control/browser/row-chips.tsx`) opens the synced https URL with no
  confirm (R4-2). Follow-up job for V.
- F11: a permission request lives for 10 minutes, as long as the push window. One that opens in the
  same instant as an earlier push expires before the next push is due, so it never pushes. Follow-up
  for P.
- An answered request stays "answered" for good if the desktop never returns; it does not expire.
- The phone app's own policy blocks the style tag of `sonner`, which `@emdash/ui` bundles and the app
  does not use. Nothing is missing on screen. Follow-up for M.
- `doctor` looks for backups in `/mnt/nb-backups` only, whatever `EMDASH_WS_BACKUP_TARGET` says, and
  `docs/host-image.md` still says that O-06 is not merged. Follow-up for O.
- The phone answers permission prompts of Chat UI only. No run has used a real Claude login, the built
  app and a real phone together (F16, R-C).
- **The image leaves the gateway, push and the GitHub source off.** `image/provision.sh` writes no
  `EMDASH_WS_GATEWAY_LISTEN`, `EMDASH_WS_VAPID_SUBJECT` or `EMDASH_WS_SENTINEL_APP_ID`, and `host.env`
  has no field for them. Nothing reads the `desktop-factory.pub` it writes, so `DESKTOP_FACTORY_KEY`
  authorizes no desktop. The guide's "Host" page has the steps by hand. Found by R-03; follow-up for O.
