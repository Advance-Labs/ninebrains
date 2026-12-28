# Plan: the Ninebrains software factory

**Status: planned, not started.** See [`STATUS.md`](STATUS.md).
On 2026-12-24 the user asked for the full build and delegated every open decision below. He has not
reviewed them one by one, so treat each as reversible unless it says **User**.

Written 2026-12-24 against `main` at `683fba892`. Research:
[`reports/Autonomous software factory patterns.md`](../../../reports/Autonomous%20software%20factory%20patterns.md).

Target behavior: Lucas labels a GitHub issue or adds a roadmap node (a labeled Linear issue arrives as
a proposal he starts with one click). Ninebrains turns it into a job, runs it in its own worktree,
gates it, and opens a PR with evidence. An always-on
host watches his GitHub org, his work Slack and Linear, drafts replies and proposes work. His phone
buzzes only when something needs him (at most a few times a day, never in quiet hours), shows a generic notice on the lock screen, and lets him answer or approve after a
biometric unlock. A Mission Control view on the desktop and the phone
shows every agent as **Needs you / Ready for review / Working / Done**. Nothing lands on `main`
until the gate gaps are closed and Lucas merges it; app-owned landing comes last, after a trial.

The build ships in four stages, each a stopping point: **A** desktop Mission Control, **B** roadmap
execution, **C** host, phone and monitor, **D** auto-land (held). See
[`02-execution.md`](02-execution.md#stages-ceilings-and-lucass-time) for spend ceilings and Lucas's
time per stage.

| Page                                             | Use it for                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| [`00-design.md`](00-design.md)                   | Why, approaches considered, what exists, architecture, security, non-goals, assumptions   |
| [`01-contracts.md`](01-contracts.md)             | Shared types. Frozen once job C0 merges                                                   |
| [`02-execution.md`](02-execution.md)             | Job graph, waves, file ownership, swarm rules, end-to-end acceptance                      |
| [`03-lucas-checklist.md`](03-lucas-checklist.md) | GitHub, identity and device settings only Lucas can change, by stage, with time estimates |
| [`briefs/`](briefs/)                             | Shared preamble plus one dispatch brief per lane                                          |

## Decisions

Chosen by the user: goals 1–6 in [`00-design.md`](00-design.md#why), the hard build boundaries
(agents open PRs, never merge, release, deploy, touch real data, change protection, or send as
Lucas), and the 2-heavy-job limit. The rest are our calls. Review rounds 1–6 changed several of them;
the full list with rationale is in [`00-design.md` → Decisions](00-design.md#decisions).

| #   | Decision                                                                                                                                                                                                                                                                                                            | Consequence                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Gate hardening (lane H) comes before anything pushes.** U-1 (identities, PATs, connectors, rulesets, push protection) precedes every flag flip and unattended worker, not the code (R6-sec-B1); H-01/03/05/06/07/10 precede the first factory push (stage B); H-02/04/08/09 precede auto-landing (stage D)        | Autonomous landing is the last thing switched on, not the first                                                                           |
| 2   | The **Brain stays in the desktop app** for this build. The always-on host runs the parts that must never sleep: monitor, escalation queue, push, phone gateway, fleet projection                                                                                                                                    | Roadmap execution pauses while the Mac sleeps; asks and pings do not. A headless Brain on the host is lane Q, held behind ADR 0010        |
| 3   | One **factory runtime** in `packages/core/src/runtimes/factory/` runs on the host only. Without a host, Mission Control derives everything on the desktop from state that already exists                                                                                                                            | Desktop and phone read one needs-you queue; no store until there is a second device (R2-3)                                                |
| 4   | **Every factory job gets its own short-lived worktree and branch**, not a slot in a long-lived lane                                                                                                                                                                                                                 | One job, one branch, one PR. Lanes made by hand keep working as today                                                                     |
| 5   | **The app's main process pushes and opens PRs** with the `nb-bot` builder PAT, from a main-owned repo. Factory agents hold no GitHub credential; other agent lanes hold at most that builder PAT, which has no `workflow` scope and cannot merge past the ruleset                                                   | SEC-32 stays true; the model never has merge authority. A GitHub App for pushes waits for K-04 (R2-5)                                     |
| 6   | **Ready for review needs `verified` at the PR head, CI green and mergeable; auto-landing (stage D) also needs a rigor floor of 7/6, the low-risk tier and the stage-D H checks.** LLM review can veto, never approve alone                                                                                          | Stays inside the north star's "no merge based solely on AI review"                                                                        |
| 7   | **Lucas merges in the GitHub UI** in v1. The app-owned landing queue (K-04) is held until after a 20-PR trial, then ships dark (`FACTORY_AUTOLAND_ENABLED = false`) and refuses to run without a no-bypass ruleset                                                                                                  | Turning it on is a **User** step after a measured trial                                                                                   |
| 8   | The monitor **polls**; no webhooks                                                                                                                                                                                                                                                                                  | No public ingress on any machine                                                                                                          |
| 9   | The monitor uses **bot identities** (GitHub App, Slack bot, Linear app user), read-only by default, and checks at start that each send identity is a bot. Outbound text is a **draft** until Lucas approves it                                                                                                      | Nothing is ever sent as Lucas (R3-5)                                                                                                      |
| 10  | The phone is a **PWA over Tailscale**, served by the host's factory process. Push is **Web Push** from the host with an encrypted, content-free payload                                                                                                                                                             | No app store, no relay we run, no Apple developer account. A native wrapper only if Web Push proves unreliable                            |
| 11  | **Phone approvals are WebAuthn assertions** over the hash of a binding the phone recomputes from the payload it shows; a single-use nonce is the replay control                                                                                                                                                     | A tap approves exactly what was shown, once, after biometric unlock. The passkey syncs to Lucas's other Apple devices (SEC-51)            |
| 12  | The host image is a **pinned Ubuntu 24.04 cloud image plus a generated NoCloud seed**, exported as a system VDI and a state VDI with `seed.iso`. No mkosi, NixOS or live-build                                                                                                                                      | Smallest thing that boots the same way everywhere; Ubuntu ships the security updates. A deliberate substitution for "custom Linux distro" |
| 13  | On Zephyr the host is a **VirtualBox VM (`nb-host`)**, not WSL                                                                                                                                                                                                                                                      | Matches Zephyr's real setup (Windows 10 Home, VirtualBox, no Hyper-V). WSL stays the Windows 11 path; macOS gets a launchd agent          |
| 14  | **Mission Control is a new view.** The Add-context bar, Activity badge and remaining Brain-era entry points are hidden by fork flags, not deleted                                                                                                                                                                   | Upstream code stays mergeable; flags flip back in one line                                                                                |
| 15  | Public-repo CI stays on **GitHub-hosted runners**. The org `advlabs` runners never run ninebrains workflows                                                                                                                                                                                                         | The global "self-hosted" rule does not apply to this public repo (see security map G11)                                                   |
| 16  | The build is written by **supervised developer sessions** (the kind Lucas runs daily): they push a branch and open a PR (draft until three reviewers pass), and Lucas reviews and merges it. Flags default off. They never merge or label; workflow files ship as patches. After U-1 they push with the builder PAT | Replaces shared-host rule 1 ("do not push or open PRs") for this plan only                                                                |

## Relationship to other plans

- [`shared-host/`](../shared-host/README.md) supplies the host, the catalog and the phone design
  (`briefs/M-phone.md`). Lanes N and M here **replace** its held lane M; its rules (pairing,
  allowlist, own SEC entry, watch-only default) carry over unchanged.
- [`docs/plans/brain-headless-cli.md`](../../../docs/plans/brain-headless-cli.md) is the starting
  point for lane Q.
- `docs/strategy/` (charter, definition of done) governs execution. Its `dag.md` is stale; this plan
  does not depend on it.
