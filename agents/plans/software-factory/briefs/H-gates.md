# H: merge-gate and credential hardening

Nothing in this plan lands code on its own until this lane and the
[Lucas checklist](../03-lucas-checklist.md) are done. GitHub settings are Lucas's; this lane changes
only the repo. H-01, H-03, H-05, H-06 and H-07 run in wave B0 and H-10 in B1, before the first code
that pushes (K-02). H-05a runs in stage A only if S0-a finds A8 false. H-02, H-04, H-08 and H-09 are stage D: they harden `merge-pr.mjs` and `canLand()`, which
nothing runs until K-04 (decision R2-4).

**Owns:** `docs/THREAT-MODEL.md` (H-01; then N-01 and P-01 append), `.github/**` except
`release-workspace-server.yml` and `host-image.yml` (workflow files as patch files, swarm rule 12),
`.github/CODEOWNERS`, `tooling/scripts/**`, `tooling/git-hooks/**`, `CONTRIBUTING.md`,
`apps/emdash-desktop/src/core/features/exec-runs/api/node/sandbox-settings.ts`,
`packages/core/src/primitives/agent-env/`, `apps/emdash-desktop/src/core/features/brain/node/launch-config.ts`,
`apps/emdash-desktop/src/core/features/github/node/services/git-credential-server.ts` and the
project GitHub account resolution (credential source only),
`apps/emdash-desktop/src/core/features/gates/node/capabilities/command-slots.ts`,
`apps/emdash-desktop/electron-builder.config.ts` (fuses only, H-10), the release-build
remote-debugging refusal and the main-side presence helper in `apps/emdash-desktop/src/main/` (H-10),
`packages/gates-core/src/{landing-tiers.json,landing-tiers.fixtures.json,classify.ts}` _(new)_,
`packages/gates-core/src/landing-policy.ts` _(new, stage D)_.
**Heavy:** yes for H-05, H-08 and H-10; the rest run `test:tooling` or single-package tests.
**Tier:** critical. Say "security-sensitive" at the top of every PR body (no label in v1, R3-25).
Lucas merges in the GitHub UI and never runs this
lane's `merge-pr.mjs` from a PR branch.

**H-01 Threat model.** Add a section "Merge, landing and operator credentials" with SEC-48, SEC-49 and
SEC-55 from [design §Security](../00-design.md#security), threats G1–G12 and C1–C21, and the test that
proves each requirement (or "Open" with the owning job). State plainly: **in v1 the `main` ruleset is
the only enforced merge control**, because Lucas merges in the web UI; H-02, H-04 and H-09 close G2,
G3 and G4 only for the stage-D path, and G2 and G4 stay listed as closed by the ruleset (Code Owners
review, dismiss-stale, 1 approval) until K-04 uses them. C2 is closed by U-1 (app OAuth grant
revoked, per-project PATs) and tested by H-05. State that the pre-push check is advisory and the
runtime control is U-1 before any flag flip or unattended worker (R6-sec-B1); record SEC-51's two residual risks and SEC-54's Sentinel
Issues-write limit. Keep
SEC numbering contiguous.

**H-03 Tiers (G5, stage B).** One source of truth, `landing-tiers.json`
([contracts §6](../01-contracts.md#6-landing-policy)). In stage B the only reader is `GC/classify.ts`
(desktop tier chip), tested against `landing-tiers.fixtures.json`; H-09 writes the `merge-pr.mjs`
reader in stage D (R4-11). **No new dependency** (R5-24): `classify` returns the literal union
`'low' | 'standard' | 'human_only'`, which brain-core's `RiskTier` accepts structurally; no
`package.json` or lockfile change.

- `lowAllowPatterns` (explicit allowlist): non-test code files under `apps/*/src/**` and
  `packages/*/src/**` (`*.ts`, `*.tsx`, `*.css`) outside every protected and human-only path; docs
  under `docs/guide/**`. Everything else is `standard` or `human_only`.
- `humanOnlyPatterns`: `.github/**`, `tooling/**`, `apps/*/scripts/**`, `apps/*/build/**`,
  `apps/*/tooling/**`, every `**/package.json`, `**/project.json`, `**/tsconfig*.json`,
  `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `nx.json`, `.npmrc`, `.pnpmfile.cjs`, `.gitattributes`,
  `.gitmodules`, `.nvmrc`, `mise.toml`, `.oxlintrc.json`, `.oxfmtrc.json`, `**/vitest.config*`,
  `**/electron.vite.config.*`, `**/*.test.*`, `.claude/**`, `AGENTS.md`, `**/CLAUDE.md`,
  `agents/**`, `apps/emdash-desktop/drizzle/`, `packages/brain-core/src/store/sqlite/migrations.ts`,
  and every security path: `packages/core/src/services/pty/`, `apps/emdash-desktop/src/core/services/ssh/`,
  `apps/emdash-desktop/src/main/host/updates/`, `packages/core/src/primitives/git-credentials/`,
  `apps/emdash-desktop/src/core/features/github/**`, `apps/emdash-desktop/src/main/core/acp/`,
  `packages/core/src/runtimes/acp/**`, `packages/core/src/runtimes/factory/**`,
  `packages/wire/src/api/transports/websocket*`, `packages/plugins/src/issues/**`,
  `apps/workspace-server/src/factory/**`, `apps/workspace-server/src/daemon/**`,
  `apps/workspace-server/{host-setup,image}/**`, `apps/mobile/**`,
  `apps/emdash-desktop/src/core/features/{intake,landing,escalations}/**`,
  `apps/emdash-desktop/src/core/features/machines/node/factory-identity/**`,
  `packages/gates-core/src/**`, and this lane's own and swarm-rule-9 paths (R3-18):
  `apps/emdash-desktop/src/core/features/exec-runs/**`, `packages/core/src/primitives/agent-env/**`,
  `apps/emdash-desktop/src/core/features/{brain,lanes,gates}/**`,
  `apps/emdash-desktop/src/core/primitives/app-identity/api/fork-flags.ts`,
  `apps/emdash-desktop/src/main/**`, `apps/emdash-desktop/src/entry/**`, `packages/wire/**`,
  `packages/brain-core/**`, `apps/emdash-desktop/src/core/services/{pull-requests,app-secrets}/**`,
  `apps/workspace-server/src/{gateway,commands}/**`, `apps/emdash-desktop/electron-builder.config.ts`.
- Both paths of a rename are classified; symlinks, file-mode changes and submodule changes are
  `human_only`.
- A test fails if any path owned by lanes C0, E, H, J, K, N, P or O in
  [file ownership](../02-execution.md#file-ownership), or listed in swarm rule 9, can classify as
  `low` (F3).
- `.github/CODEOWNERS` keeps only Lucas's `* @zordhalo` catch-all; no per-path entries (they add
  nothing while the catch-all names the only owner).
- Tamper detector (used by K-03 as feedback, by `canLand` in stage D): deleted test files, added
  `.skip(`/`.only(`, or edits to gate config.

**H-05a Per-repo credential source (stage A, only if S0-a finds A8 false).** The credential server
serves each project's configured PAT and never falls back to the operator OAuth token. Shipped as a
patch file plus tests; Lucas applies it in U-1 step 4. Not heavy.

**H-05 Agent credentials (C2, C3, C5, C6, C12, stage B).** Changes to what an attended lane receives
(credential source, MCP and connector limits, the `~/.ssh` deny) apply only while `FACTORY_ENABLED`
is on, so a release cut before R-B behaves as today even if U-1 is not done; F1 runs with it on.

- The credential server gives every agent lane type (Brain attended, plain task, reviewer, Codex) the
  project's configured PAT (builder for ninebrains, work PAT elsewhere; no `workflow`, no admin) and
  never the app's OAuth token, or nothing when none is configured. Factory-dispatched lanes get
  `none` and the SEC-13 unattended env, set in `launch-config.ts`.
- Lanes in the ninebrains project start Claude with `--strict-mcp-config` (only the project's
  `.mcp.json`) and no claude.ai connectors (the switch S0-a finds for A9, else a separate
  `CLAUDE_CONFIG_DIR` with no connector login), so no tool acts as Lucas (C12). Lanes in other
  projects and Codex lanes keep their MCP servers; U-1 step 5 limits every GitHub-capable one to the
  work PAT, and F1 proves none of them can approve a ninebrains PR (R4-4).
- Add to `SECRET_HOME_PATHS` (macOS and Linux forms): `Library/Application Support/com.vercel.cli`,
  `.vercel`, `Library/Preferences/.wrangler`, `.wrangler`, `.supabase`, `.config/stripe`,
  `.config/configstore`, `.config/op`, `.terraform.d`, `.config/hub`, `.yarnrc.yml`, `.npmrc`,
  `.config/gh-admin`, `.ninebrains/workspace-server/secrets`, `.codex/config.toml`, and the desktop
  userData files that hold safeStorage blobs (the factory identity key, pinned phone keys, the
  builder PAT; R4-26); add the same to the sandbox deny lists.
- **`~/.ssh` (R4-3):** sandboxed lanes are denied every file under `~/.ssh` except the `dev` key the
  lane is given (and `known_hosts`, `config` read-only); git over SSH uses that key only. Unsandboxed
  Codex lanes still see the directory, so U-1 step 10 makes every key that reaches Zephyr, the
  `advlabs` hosts or host `admin` prompt on use. F1 runs `ssh -o BatchMode=yes zephyr true` and the
  same for host `admin` from every lane type; both must fail.
- **Attended Codex lanes have no sandbox (C4)** and are treated as holding everything the macOS user
  holds. U-1 removes the admin identity from that user, so this means the per-repo PATs and the
  `dev` SSH key. Record it in `STATUS.md` Known limits.
- Brain attended lanes get an egress allowlist without `api.github.com`.
- A test suite (F1) that starts each lane type against a temp project with a fake credential helper,
  a fake `gh` config (default and `gh-admin` dirs), a throwaway keychain item and fake `~/.ssh` keys,
  and asserts `git credential fill`, `gh auth token`, a push touching `.github/workflows/`, a tag
  push, the MCP tool list (no GitHub-writing or Linear tool in a ninebrains lane), and reading each
  secret path behave as SEC-11/49 say. F1 also asserts no lane finds an `nb-bot` web session (cookies
  in every installed browser profile, Keychain web passwords) or any classic or `workflow`-scoped
  token (R5-2). Host lane types run in a two-user container
  (`dev` cannot read `nbfactory` or `nbtriage` files). Never a real keychain item.

**H-06 Gate script (stage B).** A **~30-line wrapper** (R5-26): bring `gated.mjs` into
`tooling/scripts/` reusing the existing `gate-slots.mjs` lease code (no rewrite), invoked as
`gated.mjs <cmd> [args]` with **no `--`** (the current script spawns `argv[0]`; R5-5), and make `gate-slots.mjs`,
`gated.mjs` and the in-app `command-slots.ts` share **one host-wide lease set**: one lease file per
slot under one lock directory, each holding the gate process's pid **and its start time** and taken
with an exclusive create; stale leases (dead pid, or a live pid with a different start time) are
reclaimed. A lease is owned by the gate process, never claimed
through an environment flag, so an agent cannot fake "gate-held" to dodge the stall watchdog or
starve slots by setting a variable. A gate process that is waiting writes a `waiting/` entry (pid,
start time, since) so K-01 can subtract slot waits from a job's wall clock (R4-15). Slot count from
config (2 on the Mac, 1 on `nb-host`). A lease is held at most **90 minutes**: the gate then stops
its child and releases, so `gated.mjs sleep 99999` cannot starve the slots; leases older than 30
minutes are listed in Mission Control's banner. Tests: a factory worker's heavy command waits while
the CLI gate holds both slots, and its waiting entry exists for that time; the 90-minute cap
releases; **one conformance test** runs the TS (`command-slots.ts`) and mjs lease code against the
same lease directory and proves they see each other's leases. Export a read-only
`isHoldingLease(pid, startTime)` (holding or waiting) from `command-slots.ts`; E-08 wires it into
E's stall watchdog (R3-19, R4-27). H-06 does not edit E's files. Document in `CONTRIBUTING.md` how
to point the `~/.claude` hook at it. Coordinate with open PR #179: if it merges first, rebase onto
it.

**H-07 Workflows (G6, G8, G10, G12, stage B).** `environment: release` is already in `release.yml`
from U-1 step 9b (R5-2); H-07 checks it covers every job that reads a secret and adds any missing as
a patch. As patch files: `merge_group:` in `ci.yml`; every action pinned to a SHA and
`persist-credentials: false` in `build-matrix.yml`, `code-consistency-check.yml`,
`workspace-server-package-check.yml`; explicit minimal `permissions:` on every workflow.
`release-workspace-server.yml` belongs to lane O: put the exact lines in your handoff. Fix "private,
free plan" comments in `merge-pr.mjs`, CODEOWNERS and `CONTRIBUTING.md` directly, and in `ci.yml` in
the patch.

**H-10 Electron fuses (C11, stage B, wave B1).** In `electron-builder.config.ts` (via
`@electron/fuses`, already a transitive dependency of electron-builder; confirm before adding it)
set `RunAsNode`, `EnableNodeOptionsEnvironmentVariable` and `EnableNodeCliInspectArguments` **off**
and `EnableEmbeddedAsarIntegrityValidation` and `OnlyLoadAppFromAsar` **on** for release builds.
**Release builds refuse to start** when `process.argv` (or `ELECTRON_EXTRA_LAUNCH_ARGS`) carries
`--remote-debugging-port` or `--remote-debugging-pipe` (R5-4): Chromium's DevTools endpoint would let
same-user code drive the renderer and call its Wire clients. Ship the **presence helper** in main
(`systemPreferences.promptTouchID`, typed confirmation elsewhere) that J-02 (Resume), J-03 (Start),
V-04 (`repos`/maintainer edits) and V-05 (draft Send) call from their main-side handlers.
Keep a separately named dev-only profiling build with inspect on, never auto-updated. Add the
sandbox deny rules that stop agent lanes signalling the app (`signal` to non-children) and looking
up its mach services. Tests: a packaged-build smoke that `ELECTRON_RUN_AS_NODE=1` gives no REPL,
`--inspect` and `NODE_OPTIONS=--inspect` open no port, `kill -USR1` opens no inspector, and a
launch with `--remote-debugging-port=0` or `--remote-debugging-pipe` exits before any window (F1);
the presence helper refuses without a successful prompt (unit test with a fake).
Update the `profile-packaged-main-process` note in `agents/` to use the profiling build.
**Dev builds** (`pnpm run dev`, R4-30) use their own userData directory and safeStorage item name
and never load the builder PAT, the factory identity key or pinned phone keys; test that a dev
build started against a release build's userData finds none of them.

**H-11 Close C11 (stage B, after H-10).** H-10 could not turn `RunAsNode` off: the wire workers use
`child_process.fork`, and the Claude and Codex ACP adapters, brain-mcp and the Brain TUI run the app
binary with `ELECTRON_RUN_AS_NODE=1`. Move the workers to `utilityProcess`, give the others another
Node runtime, set `runAsNode: false`, and add the no-REPL case to `fuse-smoke.ts`. **H-10 is not done
and C11 stays open until this merges.** Accepting the gap in a release is Lucas's decision.

**Stage D (held, prerequisites of K-04):**

- **H-02 `ci-ok` provenance (G4).** In `require-green.mjs`, resolve each `ci-ok` check run to its
  workflow run and accept it only if the run's `path` is `.github/workflows/ci.yml`, its `head_sha`
  equals the target SHA, and its event is `pull_request`, `push` or `merge_group`. Recorded-fixture
  tests: forged job name in another workflow, newer forged run, correct run (F2).
- **H-04 SHA-bound security review (G2).** For protected paths, `merge-pr.mjs` requires an approving
  review whose `commit_id` equals the head SHA from a login in `tooling/scripts/security-reviewers.json`.
  The `security-reviewed` label returns here as an extra signal; a workflow patch removes it on
  `synchronize` (`pull_request_target`, no checkout, `issues: write` only, SHA-pinned) (F4).
- **H-09 Classifier and base-SHA reads (G3, G5).** Write the `merge-pr.mjs` classifier against
  `landing-tiers.fixtures.json` (it must agree with `GC/classify.ts` on every fixture), and make
  `merge-pr.mjs` read CODEOWNERS and `landing-tiers.json` via the contents API at the **base** SHA,
  never from disk.
- **H-08 `canLand()` (G7).** Implement `canLand` per contracts §6 in `landing-policy.ts`, pure, using
  `classify` from H-03, with a table test per refusal reason, one passing case,
  `security_review_missing` for a `standard` PR touching a protected path, and `human_only` never
  `ok`. Consider letting added or modified test files count as `low` when the tamper detector is
  clean; decide with K-04's trial data.

**Done when:** each fix has a test that fails on `683fba892` and passes after; `pnpm run test:tooling`
passes; H-05's suite records the result for every lane type including host ones; `GC/classify.ts`
passes the fixture table, including every human-only path, both rename sides, symlinks, mode
changes and the lane-owned-path test (the `merge-pr.mjs` reader joins in H-09); the threat-model section lists every G and C row with its test
or owner and the v1 merge-path statement.
