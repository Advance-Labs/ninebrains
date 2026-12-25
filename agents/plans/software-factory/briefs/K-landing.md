# K: branch per job, PRs, landing state

Stage B (K-01..K-03); K-04 and K-05 are stage D, held. **Owns:**
`apps/emdash-desktop/src/core/features/landing/{node,browser,contributions}/` (R5-25),
`apps/emdash-desktop/src/core/features/lanes/node/`,
`apps/emdash-desktop/src/core/features/gates/node/runner/`,
`apps/emdash-desktop/src/core/features/gates/node/capabilities/review-checkout.ts` (R4-21),
`apps/emdash-desktop/src/core/features/brain/node/unattended.ts`,
`apps/emdash-desktop/src/core/services/pull-requests/node/` (additive only).
**Heavy:** yes. **Depends on:** C0-A, H-05 (K-01, K-02), H-06 (K-01), H-10 (K-02), J-01, H-03 (K-03); K-04 on
stage D.
**Tier:** critical.

**Job writes (R7-arch-B1).** K writes job state only through J-01's Brain methods: `updateLanding`
(every `Job.landing` change in K-01..K-03, starting with `branch` at K-01), `requeueFactoryJob`
(K-01 `interrupted`; K-03 `ci_red`, `regate`) and `recordGateResult` with `headSha`/`baseSha` (K-02).

**K-01 Job worktrees.** Implement `JobWorktreeProvisioner` in `features/lanes/node/`: on assignment
of a factory job, create a Task worktree on branch `factory/<jobId>` from `baseBranch`, run it
unattended (`DEFAULT_UNATTENDED_BUDGETS`, wall clock from `FactoryBudgets` in **awake time minus
time the job's gate processes spend in H-06's `waiting/` entries**, passed in `unattended.ts`). K-01
is the **only** owner of requeue-on-interrupt: a job interrupted by sleep, by a wall-clock timeout
that would not have tripped without slot waits, or by an app restart or auto-update (no orphaned
`claude -p`: kill the worker's process group on quit, requeue on start) goes `claimed | running |
verifying → failed → ready` with `requeueReason: 'interrupted'` (C0-A's frozen state machine, R5-12)
and is requeued without counting as a block (R3-12, R4-15),
agent git credentials `none`, gate rigor testing 7 / security 6 so the reviewer gate runs. **Refuse non-sandboxed providers** (`unsupported_provider`; Codex today) and refuse below the
disk floor. Reap with `git worktree remove` when the PR merges or closes, or the job is archived.
Hand-made lanes behave as today (test).

**K-02 Push and PR.** In main only:

- Main first **fetches `<baseBranch>` itself** into its main-owned repository (the same fetch K-03
  uses for `baseSyncSha`) and takes `baseTip` from that fetch, never from a ref in the worker's
  repository (`refs/remotes/origin/*` there is worker-writable). The gate runner sets
  `gateSpec.baseRef` to `git merge-base <baseTip> <headSha>`, ignoring any creator-supplied value,
  and records `headSha`/`baseSha` on the verdict. Before `commit-tree` and again before push, main
  asserts `verification.baseSha` is `baseTip` or an ancestor of it (`git merge-base --is-ancestor`
  in the main-owned repo); otherwise it refuses, blocks the job and adds a digest line (R8-sec-B3).
- **Gates verify what is pushed** (R4-21): `review-checkout.ts` makes a clean checkout of the
  worker's `headSha` (a detached worktree under the app's data dir, uncommitted-change copying
  **off**) and the gates run there. Uncommitted edits in the worker worktree are never verified and
  never pushed.
- After a `verified` (or `unverified`, which goes to `needs_human`) verdict, main **builds one
  squash commit** (R5-3) with `git commit-tree`: tree = the verified `headSha`'s tree, single parent
  = `verification.baseSha`, author and committer `nb-bot <nb-bot's noreply address>`, message written
  by main (job title and id, no worker text). The worker's commits, messages and author identities
  never leave the Mac. Then **scan for secrets** (R3-13): refuse the push, block the job and add a
  digest line when the squash commit's full diff (`git diff --text` against its parent), its message
  or the PR body contains a token pattern (`ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`,
  `github_pat_`, `sk-ant-`, `sk_live_`, a word-bounded `sk-` followed by 20+ key characters, `npm_`,
  `xox[abpe]-`, `xapp-`, `lin_api_`, `AKIA`, `-----BEGIN … KEY`) or exactly matches any secret main
  holds (F24). Then push from a **main-owned independent repository** (the T33 pattern: `git init
--template=` under the app's data dir, objects through `objects/info/alternates`, its own config,
  no hooks), always through `hardenGitExec`, with exactly `+<squash commit>:refs/heads/factory/<jobId>`
  (forced: `factory/*` branches belong to main and a requeued job rewrites them). Refuse when the
  worker's object store has its own `objects/info/alternates` (no chained alternates). Never run git
  with the worker worktree's config or hooks.
- The credential is the `nb-bot` **builder PAT** the app already holds (decision R2-5; no Factory
  App in v1), read from the app secret service in main and handed to git through an askpass helper,
  never argv, never written to disk, never in an agent env. The worker holds nothing, so SEC-32 still
  holds: only main pushes. Main runs the [pre-push check](README.md#pre-push-check) logic on the
  credential it is about to use (login `nb-bot`, fine-grained) before every push, as a tripwire. The draft PR is
  opened with the same PAT: title from the job, body starting with "What you need to read in this
  PR", then job id, source link, evidence summary, gate results and the tier. Record
  `lastFactoryPushSha` (the squash commit) and the PR body and base main set.
- `landing.status` reports per repo: builder PAT present and covering the repo, and "ruleset found"
  only if S0-a's A7 says the PAT can read branch rules (otherwise the field is omitted).

**K-03 Landing state.** State machine on `Job.landing` per [contracts §2](../01-contracts.md#2-jobs-brain-core-shared-file),
no new table. Poll through `PullRequestEngine.syncChecks` and implement `BaseCiStatus` from the same
synced data. Red CI: requeue with the failing check names and log tail as feedback, counted against
the job's attempts; on the limit, `needs_human`. Red CI after the job is `done` uses the factory-only
`done → ready` edge with `requeueReason: 'ci_red'`; a head change that needs the gates again uses it
with `regate` (R5-12). Conflicts: from synced `mergeable`/`mergeStateStatus`
(stored in `JobLanding.mergeable`), sent back to the job as feedback; no local merge-tree sweep.
**`ready`** per the v1 rule in [contracts §2](../01-contracts.md#2-jobs-c0-a-brain-core-shared-file):
PR head = `lastFactoryPushSha`, CI green, mergeable. On `ready`, K-03 marks the draft PR **ready for
review**. Each sync, main fetches the base branch itself and stores its SHA as `baseSyncSha`. If the
head moved only by an exact base merge (GitHub's "Update branch"), the verification carries over
(R4-7, R5-13) only when `head^1 === lastFactoryPushSha`, `head^2 === baseSyncSha`, `baseSyncSha`
descends from `verification.baseSha`, and the head's tree equals `git merge-tree --write-tree
<baseSyncSha> <lastFactoryPushSha>`; any other new commit re-runs the gates or is `needs_human`. A head commit that is neither `lastFactoryPushSha`
nor such a base merge (someone else pushed; every lane holds the builder PAT) → `needs_human` with a
"pushed by someone other than the factory" digest line. A PR body or base that main did not set →
a digest line and the body is not trusted. `canLand` is not called in v1. `tier` comes from H-03's
`classify` and is a chip only; a `human_only` PR can still be Ready for review because Lucas reviews
every PR. K writes state only; the host derives digest lines from fleet rows in stage C (R4-10). PR
sync detects merges done in the GitHub UI and records `mergedSha`, `mergedHeadSha`, `mergedBy`,
`mergedAt` and `mergedTreeMatches` (tree of `mergedSha` equals `git merge-tree --write-tree
<mergedSha>^1 <lastFactoryPushSha>`) → `landed`; closed → `closed`. Reap the worktree on either.

**K-04 Landing queue (held, stage D).** Built only after the K-05 trial and on Lucas's go. Spec to
carry forward:

- Prerequisites: H-02, H-04, H-08, H-09. K-04 adds `FACTORY_AUTOLAND_ENABLED` to `fork-flags.ts`
  and `LandingFacts` to the landing API (not frozen by C0-A, R3-11). Serial queue in main per `ready` job: gather `LandingFacts` (CODEOWNERS and ruleset at the base SHA
  through a main-only read-only credential named after S0-a's A7 finding), call `canLand()`. `ok` and
  `FACTORY_AUTOLAND_ENABLED` and the per-repo setting → merge with `--match-head-commit` semantics
  through a new main-only function (never the renderer-callable `mergePullRequest`), then watch base
  CI. Refuses to start if `rulesetNoBypass` is false.
- Up-to-date path: after one merge, each other `ready` PR is updated by main (update-branch API),
  which yields a new head; CI and gates re-run on the new SHA and the attempt counts against the job.
  Without that, `canLand` would refuse forever. Test with two ready PRs.
- A `human_only` PR is never merged from any escalation; a `standard` PR needs
  `securityReviewOnHead` when a protected path changed. Lucas's tap never overrides a `canLand`
  refusal.

**K-05 (User go).** No code. Lucas enables the setting after the trial in the checklist.

**Done when:**

- A fake job runs in its own worktree; two jobs never share a branch; a Codex factory job is refused;
  reaping after merge or close leaves no `git worktree list` entry.
- Tests prove the creator's `baseRef` is ignored and the verdict carries both SHAs. A factory job's gate
  spec has rigor 7/6 and the reviewer gate runs.
- The pushed branch holds exactly one commit: tree = verified tree, parent = verified base, author
  `nb-bot`, main's message. A planted `ghp_`, `ghs_`, `xapp-` or `npm_` token in the diff, or a held
  secret in the PR body, refuses the push; a token added then deleted in the worker's history, in a
  worker commit message or in a worker author email never reaches the bare repo; a file containing
  `task-runner` does not refuse (F24).
- A worker with an uncommitted change: the gates see only `headSha` and the push carries only it.
- A job whose heavy command waits 40 minutes for a slot is not timed out; an app restart mid-job
  leaves no `claude -p` and requeues over `failed → ready` with `interrupted`, without a block (F7).
- Against a local bare repo and a fake GitHub API: the push runs from the main-owned repo with the exact forced refspec; chained alternates are refused; the token is
  absent from argv (process-list spy) and from the agent env and credential helper; a hook or filter
  planted in the worker worktree never runs; the PR is draft; its body contains the job id.
- Landing state transitions are table-tested, including CI red → requeue → limit → `needs_human`,
  conflict from `mergeable: false` → feedback, a UI merge → `landed` with `mergedUnchanged` correct
  in both directions (squash, merge-commit and rebase merges), an "Update branch" merge with the
  fetched base as second parent and an equal tree → still `ready` and `mergedUnchanged` true, a merge
  whose second parent is a crafted commit with a matching tree → `needs_human`, CI red after `done` →
  `done → ready` with `ci_red`, a merge commit whose tree differs only in whitespace inside a string
  literal → `needs_human`, a lane's commit → `needs_human` with the digest line, an extra commit by
  main → re-gated, a draft PR un-drafted on `ready` (F8).
- No code path in K-01..K-03 calls a merge API (spy); verified + green + mergeable at head →
  `ready`, anything else stays out of `ready` (F8).
