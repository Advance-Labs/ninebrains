# Upstream patches

Every change Ninebrains makes to files inherited from Emdash (`generalaction/emdash`, forked at
`dbf690c`). Keep this list current: it is what makes an upstream rebase cheap. New Ninebrains-only
files are listed at the end. Code comments on patched lines start with `Ninebrains:`.

Paths are relative to `apps/emdash-desktop/` unless they start with `.github/`, `apps/`, `tooling/`
or are root files.

## 1. Emdash-hosted infrastructure cut (task 0.1 / W0)

| File | What | Why |
|---|---|---|
| `src/core/primitives/app-identity/api/fork-flags.ts` (new) | `UPDATES_ENABLED`, `HOSTED_ACCOUNT_ENABLED`, `TELEMETRY_SETTINGS_ENABLED`, `USER_PACKS_ENABLED`, `MODEL_PROFILES_ENABLED`; `UPDATES_ENABLED` is `true`, the rest `false` | One switch per feature that needs an external service. Updates run against Ninebrains' own signed GitHub pipeline (patch 43), not Emdash's feed |
| `src/main/lib/telemetry.ts` | PostHog key/host forced to `undefined`; telemetry is opt-in (`storedEnabled !== 'true'`) | No telemetry to Emdash's PostHog; off by default and pointed at nothing. `isEnabled()` is false, so capture, identify, `/decide` feature flags, DAU, perf vitals and crash `$exception` events never send |
| `.github/actions/setup-build/action.yml` | `posthog-key` / `posthog-host` inputs and the `VITE_POSTHOG_*` env lines removed; `pnpm/action-setup`, `actions/setup-node` and `actions/setup-python` pinned to commit SHAs (W7 CI) | No telemetry key is ever baked into a build. The release and e2e builds run through this action, so its actions are pinned like the workflows' |
| `src/core/features/settings/browser/pages/general-settings-page.tsx` | Account section, UpdateCard and TelemetryCard gated by fork-flags | Remove UI that needs Emdash servers instead of leaving it broken |
| `src/core/features/settings/browser/search/settings-search.ts` | `withoutForkHiddenEntries` drops the `version`, `privacy-telemetry`, `emdash-account` entries | Search must not land on hidden settings |
| `src/main/lib/telemetry.test.ts` (new) | Asserts that a fresh profile is opted out and that nothing is fetched, even with PostHog keys in the env and the user opted in | Guards the telemetry defaults below. The upstream code fails the second case. Note: the `TELEMETRY_ENABLED` env kill switch in `bootstrap/core/config.ts` keeps its upstream default; the stored user preference is what now defaults to off |
| `src/main/host/updates/*` | Replaced electron-updater with a custom pipeline (`update-service.ts`, `feed.ts`, `download.ts`, `staging.ts`, `integrity.ts`, `apply/`, `version.ts`, `types.ts`) | Store-bought update flows (Emdash's feed, R2 manifests, electron-updater's signature checks) matched nothing we sign, so `initialize` short-circuits unless `UPDATES_ENABLED` and the real work reads `api.github.com` releases directly, verifies `SHA256SUMS.json` against Ninebrains' embedded Ed25519 key, and only then offers + applies. Tests: `src/main/host/updates/*.test.ts` |
| `dev-app-update.yml`, `dev-app-update.canary.yml` | Deleted | electron-updater is gone; nothing reads these files anymore (replaced by patch 43's direct-release pipeline) |
| `electron-builder.config.ts`, `electron-builder.canary.config.ts` | `publish: null` (both); Emdash's Azure signing profile removed; `copyright` added; Info.plist usage strings renamed; `runAfterFinish: true` on Windows | No publishing to or updating from Emdash's R2; no `app-update.yml` in the bundle (SEC-36); after a staged NSIS install the app relaunches itself |
| `src/main/host/menu.ts` | "Check for Updates…" items gated by `UPDATES_ENABLED`; install-ID header uses `app.name` | No dead update entry points |
| `src/core/features/account/node/config.ts` | auth server base URL `''` (was `https://auth.emdash.sh`) | Emdash account sign-in/link/health can never reach Emdash |
| `src/renderer/App.tsx` | Onboarding "Sign in" step only when `HOSTED_ACCOUNT_ENABLED` | First-run flow does not push users to Emdash's account |
| `src/core/features/settings/browser/components/github-connect-modal.tsx` | OAuth-via-Emdash-account card gated; device flow always offered | GitHub connect still works through GitHub CLI import and device flow |
| `src/main/core/app/submit-feedback.ts` | Default relay (`emdash-feedback-relay.real-general-action.workers.dev`) removed; throws if no relay is configured | Feedback never reaches General Action's Cloudflare Worker |
| `src/core/features/workbench/browser/window-scope.tsx`, `.../sidebar/left-sidebar.tsx`, `.../contributions/commands.ts` | "Give feedback" (sidebar, menu, palette) opens a new GitHub issue on `Advance-Labs/ninebrains` | Working entry point instead of the cut relay |
| `src/core/primitives/urls/api/urls.ts` | Docs/releases/issues URLs → `Advance-Labs/ninebrains` | Help menu and in-app links go to us |
| `src/core/features/settings/browser/components/SettingsPage.tsx`, `TelemetryCard.tsx`, `projects/.../shareable-project-settings-section.tsx` | `docs.emdash.sh` / `emdash.sh/docs` links → our README | Same |
| `src/core/services/hosts/node/settings.ts`, `.../workspace-server/provision/installer.ts`, `apps/workspace-server/install.sh` | Workspace-server artifact base URL → `github.com/Advance-Labs/ninebrains/releases/download/workspace-server` (was `releases.emdash.sh`) | Remote hosts never download from Emdash's R2. No release exists yet, so installs fail with `artifact-download-failed` until one does, or `EMDASH_WORKSPACE_SERVER_ARTIFACTS_URL` points at a mirror |
| `scripts/release/lib/config.ts` | `GITHUB_OWNER`/`GITHUB_REPO` → `Advance-Labs`/`ninebrains` | Release scripts target our repo |
| `scripts/release/build.ts` | Calls `scrubBlankSigningEnv(process.env)` (ours, in `lib/signing.ts`) just before `electronBuild()` | An unset GitHub secret reaches the step as `''`, and electron-builder reads `process.env.CSC_LINK` directly: it took `''` as a certificate path and failed the first v0.1.0 mac build with "<deploy dir> not a file". Blank must mean absent before electron-builder looks. Test: `scripts/release/release-config.test.mjs` |
| `src/core/primitives/app-identity/api/app-identity.ts`, `.canary.ts` | `R2_BASE_URL` → our GitHub Releases download base (now unused by builder configs); `COPYRIGHT` added | No `releases.emdash.sh` left in the build |

Left in place on purpose: MCP catalog entries for the PostHog and Sentry MCP servers, skills.sh and GitHub skill sources. These are third-party services the user opts into, not Emdash infrastructure.

## 1b. GitHub OAuth App (branch `w0/gh-oauth`)

| File | What | Why |
|---|---|---|
| `packages/plugins/src/integrations/impl/github/index.ts` | `oauth-device` `clientId` `'Ov23…'` → `''` | Emdash's GitHub OAuth App client ID is another company's credential, and GitHub's consent page would say "Emdash" |
| `src/core/primitives/app-identity/api/github-oauth-app.ts` (new) | `readGitHubOAuthClientId()` from `import.meta.env.NINEBRAINS_GITHUB_OAUTH_CLIENT_ID`; shared "needs a Ninebrains OAuth App" message | One source for the client ID and the fallback copy |
| `electron.vite.config.ts` | `define` bakes `NINEBRAINS_GITHUB_OAUTH_CLIENT_ID` (default `''`) into the main and renderer bundles | Build-time, empty by default |
| `src/main/bootstrap/boot/phases/services.ts` | Device-flow service gets `readGitHubOAuthClientId()` instead of the plugin's ID | Same |
| `src/core/features/github/node/services/github-device-flow-service.ts` | `start()` returns the "needs a Ninebrains OAuth App" error without calling GitHub when the ID is empty | Fail closed |
| `src/core/features/settings/browser/components/github-connect-modal.tsx` | Device-flow card hidden when the ID is empty; message shown; GitHub CLI import stays (upstream has no PAT flow) | Clean fallback |
| `src/core/features/settings/browser/github-device-flow-modal.tsx` | "Authorize Emdash" copy → Ninebrains | The consent page now names our app |
| `.github/workflows/build-matrix.yml` | Passes `vars.NINEBRAINS_GITHUB_OAUTH_CLIENT_ID` to builds | CI builds pick up the ID once it exists |
| Tests | New `github-device-flow-service.test.ts` (empty ID refuses without contacting GitHub; env read and trim); `github-connect-resume.test.tsx` stubs an ID for device-flow cases and asserts the empty-ID fallback | Regression guards |

## 2. State isolation: never share Emdash's data (task 0.5 follow-up)

| File | What | Why |
|---|---|---|
| `app-identity.ts` | `USER_DATA_DIR_NAME` `ninebrains` / `ninebrains-dev` / `ninebrains-canary` | Electron `userData` holds the DB, logs, keychain-backed secrets and settings |
| `src/main/db/default-path.ts` | `USER_DATA_DIR_NAME = 'ninebrains'` (was pinned to `emdash` regardless of product) | Out-of-Electron tools (`db:reset`, drizzle-kit) can never open or delete a real Emdash DB. The DB file keeps its upstream name `emdash4.db`, inside the Ninebrains directory |
| `src/core/primitives/project-settings/api/worktree-root.ts` | Built-in worktree root `<home>/ninebrains/worktrees` | No worktree-path collisions with Emdash |
| `src/core/features/projects/node/worktree-defaults.ts` | `LOCAL_WORKTREE_ROOT_DIR_NAME = 'ninebrains'` | Same |
| `src/core/features/projects/node/settings.ts`, `src/core/features/workspaces/api/node/placement/placement-defaults.ts` | Default repositories root `~/ninebrains/repositories` | Same |
| `src/core/services/hosts/node/workspace-server/layout.ts` | Remote root `~/.ninebrains/workspace-server` | A remote host running both apps keeps two separate servers |
| `src/main/db/default-path.test.ts` (new) | Asserts the userData/DB directory, worktree root and remote root contain `ninebrains`, not `emdash` | Regression guard |
| Tests updated for the new defaults | `worktree-root.test.ts`, `layout.test.ts`, `provisioner.test.ts`, `workspace-placement-resolver.test.ts` (pool hash changes because the repo path changes) | Fixtures only |

Checked and **not** changed: the log file lives in `userData/logs` (isolated by the userData rename). Electron `safeStorage` keys its keychain entry by app name ("Ninebrains Safe Storage"). The internal `app://` renderer scheme and the `emdash-recovery://` in-window navigation are not OS-registered, so there is no protocol handler to collide. `EMDASH_HOOK_*` env vars and the agent hook commands are per-process and exit when those vars are unset. `.emdash.json` team config and the `emdash` branch-prefix default stay for compatibility (see docs/FORK.md, open items).

## 3. Rebrand, user-visible only (task 0.5)

Directories, package names and TS identifiers are unchanged (`apps/emdash-desktop`, `@emdash/*`, `EmdashLogo`).

| File | What |
|---|---|
| `app-identity.ts`, `app-identity.canary.ts` | `APP_ID` `dev.advancelabs.ninebrains[.canary]`, `PRODUCT_NAME` Ninebrains, `APP_NAME_LOWER`/`ARTIFACT_PREFIX` `ninebrains` |
| `src/main/bootstrap/boot/phases/apply-identity.ts` | `app.setAboutPanelOptions` with Ninebrains name and copyright |
| `src/renderer/index.html` | `<title>`, boot-splash mark (the website's nine-square loading mark, with a delayed ring sweep) and splash strings |
| `src/core/primitives/app-identity/browser/emdash-logo.tsx`, `emdash-shimmer-logo.tsx` | Emdash wordmark paths replaced with the Ninebrains mark + wordmark (`LogoShapes`) |
| `src/assets/images/emdash/*.png`, `*.icns`, `build/dmg-background.tiff` | File contents replaced with the original Ninebrains mark (same filenames). The DMG background lost Emdash's three-dash motif |
| `package.json` (desktop) | description, homepage, author (Advance Labs Inc.) |
| 32 source files | User-visible "Emdash" strings → "Ninebrains" (recovery dialogs and `recovery.html`, notifications, settings copy, theme names, quit dialogs, tray labels, etc.). Exact list: `git diff dbf690c --stat -- apps/emdash-desktop/src` |
| `src/core/services/notifications/node/producers/update-producer.test.ts`, `project-availability-presentation.test.ts`, `settings-search.test.ts`, `renderer/tests/browser/github-connect-resume.test.tsx` | Assertions follow the new copy and the hidden OAuth / telemetry entries |

Left as "Emdash" on purpose: copy that is only reachable through the gated account UI; and the legacy-import screens, which describe importing data from a previous *Emdash* install.

### 3a. Black and white (W9 `brand-bw`)

The mark became a 3×3 grid of nine squares and the default themes lost their colour. Geometry and
every raster now come from `tooling/brand/` (`pnpm brand`); see `docs/brand/README.md`.

| File | What | Why |
|---|---|---|
| `src/core/primitives/app-identity/browser/emdash-logo.tsx` | `LogoShapes` draws the nine-square grid instead of the octopus arms; all fills, no strokes | The mark is geometric now, and shares its metrics with `tooling/brand/glyph.mjs` |
| `packages/theme/src/themes/light.theme.ts`, `dark.theme.ts` | `accent` is an explicit monochrome `scales.accent` ramp (upstream's generated jade/teal seed and its step tweaks are gone) | The accent only drives the primary button, the selected row and the focused-lane border, so it is black in light and white in dark |
| `packages/theme/src/__generated__/theme.css`, `semantic.css` | Regenerated by `pnpm --filter @emdash/theme build:theme` | Follows the ramp above |
| `src/assets/images/emdash/*.png`, `*.icns`, `build/dmg-background.tiff` | Regenerated black and white; canary wears a ring and dev inverts | Same filenames, so upstream's asset wiring is untouched |
| `src/assets/images/ytbanner.webp` | Desaturated once (`grayscale(1) contrast(1.08)`) | The welcome backdrop was the last colour surface in the app |
| `src/renderer/tests/browser/routing-screenshots.test.tsx` | Passes `agentStatus` to the Models render | Without it the published screenshot read "Loading…"; the panel takes its data as a prop |
| `src/assets/images/emdash/emdash.icns`, `src/assets/images/emdash/emdash-canary.icns` | Rebuilt from the new tile by `iconutil` | The packaged macOS icons; same filenames, so upstream's packaging is untouched |
| `README.md` | Rewritten around the new banner, a keyword-first summary and a longer FAQ | The fork's own front page, and the repo's main search surface |
| `package.json` (root) | `+brand`, `+brand:check` scripts | Entry points for `tooling/brand` |
| `tooling/scripts/check.mjs` | `brand:check` added to the gate, with its own failure hint | A generated asset that drifts from `glyph.mjs` should fail the merge gate |
| `.gitignore` | `+.vercel/` | The Vercel CLI's local project link for the landing page |
| `pnpm-lock.yaml` | `@ninebrains/site` and its two dev dependencies (oxfmt, oxlint) | The new landing-page workspace |

The Solarized themes keep their colour: only the default light and dark themes are monochrome.

## 4. CI and repo files

| File | What | Why |
|---|---|---|
| `.github/workflows/release-{canary,prod,linux,workspace-server}.yml` | Deleted | They publish to Emdash's R2/GitHub and need Emdash's signing and PostHog secrets |
| `.github/workflows/code-consistency-check.yml` | `workflow_dispatch` only (was PR + push to `main`); `permissions` (`contents: read`, `actions: read`), a per-PR `concurrency` group and `timeout-minutes: 30` (W7 CI) | Superseded by `.github/workflows/ci.yml`, which runs the same checks and more; running both doubles the minutes. `nrwl/nx-set-shas` needs `actions: read`; without it every run failed in about 20 s with "Resource not accessible by integration" |
| `.github/workflows/workspace-server-package-check.yml` | `workflow_dispatch` only | Save Actions minutes on the private repo |
| `.github/ISSUE_TEMPLATE/config.yml` | Links → our repo | |
| `.github/ISSUE_TEMPLATE/bug_report.yml` | "emdash Version" field → "Ninebrains Version" (W8 launch prep) | Leftover Emdash branding; the app is Ninebrains |
| `package.json` (root), `tooling/scripts/check.mjs` | `licenses` script, added to `pnpm check` | Licence gate (task 0.4) |
| `tooling/scripts/check.mjs`, `package.json` (root) | `check` runs `format:check` (was `format`, which rewrote files) and the new `test:tooling` step; `--write` / `check:write` restores the writing mode; `test:tooling` script runs the node tests in `tooling/scripts`, `tooling/fake-agent/test` and `scripts/release`; `hooks:install`, `merge`, `require-green`, `labels:sync` and `release:prepare` scripts for the merge guard and releases (W7 CI) | `pnpm run check` now matches what CI runs and never edits the tree, so a green local check means a green `static` job |
| `README.md` | Replaced with a short Ninebrains placeholder; later (`53253af4c`, W7 docs) the feature list and quick start corrected to match the code: unwired features listed as "in the code, not yet reachable from the app", a "Set up gates" step, and the Brain started from the Lanes title bar; later still (W7 `w7/testsgate-prefs`) the "not yet reachable" list was retired, since the Planner, lane roles and modes and the per-project rigor override all have entry points now; later still (W8 `w8/readme`) rewritten as the public front page: licence and CI badges, and screenshots of the Brain drawer, a gate's verification result, the planner canvas and the add-lane role picker added next to the features they show; later still (same PR) given a centered HTML header (mark, name, tagline, badges, hero screenshot) using the new `docs/brand/ninebrains-mark.svg` (copied from `apps/docs/public/favicon.svg` so the README doesn't depend on the docs app's internals), and the feature list split into "In this build" and an illustrated "A closer look" table, so the illustrated bullets no longer broke the list in two; later still (v0.1.0) the status line and Install section changed from "being built" / "will be on GitHub Releases" to the shipped release, with a per-OS file table and the checksum and attestation commands | The README must not claim what the app cannot do yet |
| `apps/emdash-desktop/vitest.config.ts` | `EMDASH_TEST_BROWSER=1` forces the `browser` project on under `CI`; new `node-spawn` project (`maxWorkers: 2`, `sequence.groupOrder: 1`) takes the spawn-heavy suites out of `node`; `browser` gets `testTimeout: 15_000` and `optimizeDeps.include` for the JSX runtime (W7 CI) | CI can run real-browser tests. Spawn-heavy suites (gates capabilities, exec-runs, brain stop/unattended, override-launch) get less contention instead of looser deadlines (SEC-30 keeps its 5 s). The late JSX-runtime discovery reloaded Vite mid-run and failed browser tests |
| `packages/chat-ui/vite.config.ts` | `EMDASH_TEST_BROWSER=1` forces the `browser` project on under `CI` (W7 CI) | Same switch as the desktop app |
| `CONTRIBUTING.md` | "Before you open a PR" rewritten (non-mutating `check`, `hooks:install`, browser-test switches); new "Sign your commits (DCO)", "CI and merging" and "End-to-end tests" sections; commands list and security section updated (W7 CI); later a note that the pre-push hook skips the Playwright `browser` projects and how to opt back in (W7 `w7/prepush-skip-browser`); later still, the `pr-hygiene` row notes that a Dependabot-opened PR whose diff is an in-place `@ref`/comment-only pin swap (`tooling/scripts/bot-pr.mjs`) skips only the upstream-patch log step (W7 `w7/verified-bot-pr`) | The old text said CI ran checks on PRs, which was false, and had no DCO, merge flow or e2e guidance. The hook note matches what `pre-push.mjs` now does. Dependabot PRs that bump inherited-workflow action pins always failed the upstream-patch step because a bot can't write the row; the exemption checks the unforgeable PR author plus the diff shape (git-computed, each hunk an equal-count pin-for-pin swap with only the ref/comment free to change), not commit metadata, which GitHub signs identically for anyone who pushes through its Contents/Git Data API with Dependabot's author email |
| `.github/PULL_REQUEST_TEMPLATE.md` | Replaced: checklist for `pnpm run check`, DCO and title, the upstream-patch log, new dependencies and licences, security areas with SEC-IDs, local browser tests, 1440/390 screenshots, real-CLI use (W7 CI); later, a note that full e2e runs weekly/on `release/**` and a maintainer adds the `run-e2e` label sooner if needed (W8 launch prep) | Matches what `ci.yml` and `pnpm run merge` enforce, plus what they cannot check |
| `nx.json` | `EMDASH_TEST_BROWSER` added to the `test` target's env inputs (W7 CI) | A forced browser run must not reuse a cached result from a run that skipped the browser project |

## 5. Unattended exec path (W2 `exec-runs`)

| File | What | Why |
|---|---|---|
| `packages/core/package.json`, `packages/core/tsdown.config.ts`, `pnpm-lock.yaml` | New export and build entry `./primitives/agent-env/api` (additive) | The `exec-runs` slice builds the allowlisted agent env (`buildAllowlistedAgentEnv`, `mergeAgentEnvLayers`) for `claude -p` / `codex exec` spawns (SEC-13). Upstream has no print path, so nothing outside core imported it before |

## 6. Lanes (W1 `lanes`, Phase 1)

| File | What | Why |
|---|---|---|
| `src/core/manifests/shared/domain-contracts.ts` | `+[lanesDomain]: lanesContract` | Register the `lanes` wire contract |
| `src/core/manifests/node/controllers.ts` | `readonly lanes: LaneService` on the context + `lanes` controller entry | Serve the `lanes` contract |
| `src/main/bootstrap/boot/wiring.ts` | `lanes: services.ninebrains.lanes` | Pass LaneService into the controller context |
| `src/main/bootstrap/boot/phases/services.ts` | One `createNinebrainsServices({...})` call, `ninebrains` on `ServicesBundle`, late-bound `resolveLaneLaunch` in `tuiConversationDependencies`, bound `createConversation`/`launchTuiConversation` | Construct lanes; conversation verbs live in `conversations/node/`, which other slices may not import, so the composition root binds them |
| `src/core/features/conversations/node/tui-conversation-provider.ts` | Optional `resolveLaneLaunch(conversationId)` dependency, merged into `extraArgs` and `providerVars` in `buildStartInput` | SEAMS §3.7 launch hook; Phase 1 returns `undefined`, Phase 2 fills it |
| `src/core/manifests/shared/memento-catalog.ts` | `+lanesGridMemento` | Persist lane config and grid membership |
| `src/core/manifests/browser/view-catalog.ts` + `view-catalog.test.ts` | `+lanesViewDef`; expected ids gain `'lanes'` | Register the `lanes` view |
| `src/core/manifests/browser/browser-contributions.ts` | `+...lanesBrowserContributions.views` | Mount the lanes view runtime |
| `src/core/manifests/shared/command-catalog.ts`, `command-palette-catalog.ts` | `+LANES_COMMAND_DEFS`, `+LANES_COMMAND_PALETTE_ITEMS` | Lane shortcuts and the Open Lanes palette command |
| `src/core/manifests/browser/scope-catalog.ts` | Window scope gains `LANES_WINDOW_COMMAND_DEFS`; `+lanesViewScope` | Bind Open Lanes globally and lane shortcuts in the view |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | `'lanes.open'` handler (navigate to the lanes view) | Window-scope commands must be implemented here |
| `src/core/primitives/telemetry/api/telemetry.ts` | `FocusView` gains `'lanes'` | Navigation telemetry types view ids; drop with telemetry removal |
| `package.json` (desktop), `pnpm-lock.yaml` | `playwright` 1.60.0 devDependency; `e2e` and `e2e:run` scripts | Electron e2e harness (`e2e/`), kept out of CI |

## 7. Packs (W2 `packs`)

Append-only registrations. The slice does not touch `services.ts` or `wiring.ts`: the `packs`
controller falls back to `createFallbackPacksService` until Phase 2 wires a real one
(`src/core/features/packs/README.md`, "Wiring").

| File | What | Why |
|---|---|---|
| `src/core/manifests/shared/domain-contracts.ts` | `+[packsDomain]: packsContract` | Register the `packs` wire contract |
| `src/core/manifests/node/controllers.ts` | Optional `packs?: PacksService` on the context + `packs` controller entry (fallback service when absent) | Serve the `packs` contract with contract/controller key parity and no `wiring.ts` edit |
| `src/core/manifests/shared/memento-catalog.ts` | `+packsProjectPrefsMemento`, `+packsPrefsIndexMemento` | Per-project pack prefs and the app-level index |
| `src/core/manifests/browser/settings-page-contributions.ts` | `+packsSettingsPage` | Packs settings page |
| `src/core/features/settings/contributions/views.ts` | `'packs'` in `settingsPageTabSchema` | Settings tab id |
| `src/core/features/settings/browser/search/settings-search.ts` | `+packs` search entry (integration fix) | `settings-search.test.ts` requires every settings tab to have at least one search entry |
| `package.json` (desktop), `pnpm-lock.yaml` | `@emdash/gates-core` and `@emdash/citations` workspace dependencies | The `seo-evidence` gate and the gate capabilities type against the packages directly |

## 8. Planner canvas (W3 `planner`, Phase 3)

All append-only registrations for `src/core/features/planner/` except the last row.

| File | What | Why |
|---|---|---|
| `src/core/manifests/browser/view-catalog.ts` (+ `view-catalog.test.ts`) | `plannerViewDef` appended | New `planner` view |
| `src/core/manifests/browser/browser-contributions.ts` | `plannerBrowserContributions.views` appended | View runtime |
| `src/core/manifests/shared/domain-contracts.ts` | `[plannerDomain]: plannerContract` | Wire contract |
| `src/core/manifests/node/controllers.ts` | optional `planner?: PlannerService` on the context + `planner` controller (falls back to an in-memory, Brain-less service when unset) | Keeps typecheck green until `services.ts`/`wiring.ts` pass the real service |
| `src/core/manifests/shared/memento-catalog.ts` | `plannerViewportMemento` | Persisted pan/zoom retention |
| `src/core/primitives/telemetry/api/telemetry.ts` | `'planner'` added to `FocusView` | Navigation telemetry passes any `ViewId` as `from_view` |
| `package.json` (desktop), `pnpm-lock.yaml` | `@xyflow/react` (MIT), `@ninebrains/brain-core` (workspace) | Canvas + compile |

## 9. Release pipeline (W4 `release`, plan 7.1/7.2)

Full rationale in `docs/RELEASING.md`.

| File | What | Why |
|---|---|---|
| `electron-builder.config.ts`, `electron-builder.canary.config.ts` | `publish: null` (was GitHub draft); mac dmg+zip for arm64 **and x64**, signing from `resolveMacSigning(env)` (`identity: '-'` ad-hoc, `notarize: false` with no env); win nsis only (msi dropped), `resolveWinSigning(env)`; linux AppImage+deb (rpm dropped); `nsis.differentialPackage: false`, `nsis.runAfterFinish: true`; `artifactName` `Ninebrains-${version}-${os}-${arch}.${ext}` | SEC-36: no `app-update.yml` or `latest*.yml` — the updater (patch 43) reads GitHub Releases directly and has no manifest to be hijacked. `runAfterFinish` relaunches the app after a staged NSIS install on Windows; OS signing still switches on from env only and never fails without it |
| `scripts/release/build.ts` | `--release-id` optional: without it, no GitHub token or draft check (local mode); default targets drop rpm and msi; `cpSync(..., { verbatimSymlinks: true })` when copying `release/` out of the deploy dir | Build jobs run with `contents: read`, and the same path works on a laptop. Without `verbatimSymlinks`, the `.framework` symlinks in the copied app pointed into the deleted deploy dir, so `codesign --verify` (and `verify-mac.ts`) failed. This is an upstream bug |
| `package.json` (desktop) | `version` 1.2.4 → 0.1.0 | Ninebrains' first version; nothing keys state or migrations off it (RELEASING.md, Versioning) |

New files: `.github/workflows/release.yml`, `docs/RELEASING.md`,
`scripts/release/checksums.mjs`, `scripts/release/checksums.test.mjs`,
`scripts/release/release-config.test.mjs`, `scripts/release/lib/signing.ts`.

Upstream release scripts left in place but unused by our workflow: `prepare-release.ts`,
`upload-github-assets.ts`, `finalize-release.ts` (R2 promotion), `notarize-mac.ts`,
`verify-linux.ts` (keyed to upstream's artifact names), `verify-win.ts` (needs a valid signature).

## 10. Gates wiring (W5 `gates-wiring`, Phase 4)

Append-only registrations, plus one accessor. The slice doesn't touch `services.ts` or
`wiring.ts`; the `gates` controller falls back to an "unavailable" verification service until
the composition root passes one (`src/core/features/gates/README.md`, "Wiring").

| File | What | Why |
|---|---|---|
| `src/main/host/browser/browser-webcontents-registry.ts` | `+getWebContents(browserId)` (5 lines) | The CDP gate host attaches to a lane's webview by browserId (SEAMS §3.12) |
| `src/core/manifests/shared/domain-contracts.ts` | `+[gatesDomain]: gatesContract` | The `gates` wire contract (Job verification modal) |
| `src/core/manifests/node/controllers.ts` | Optional `gates?: GatesVerificationService` on the context + `gates` controller entry | Serve the contract with key parity and no `wiring.ts` edit |
| `src/core/manifests/browser/browser-contributions.ts` | `+...gatesBrowserContributions.modalDefs` | The `jobVerificationModal` modal |
| `src/renderer/tests/browser/modal-catalog.test.ts` | `'jobVerificationModal'` in `expectedModalIds` | The test pins every registered modal id |
| `src/core/manifests/shared/settings-contributions.ts` | `+'ninebrains.gates': gatesSettingsContribution` | Rigor sliders and evidence retention |
| `src/core/manifests/browser/settings-page-contributions.ts` | `+gatesSettingsPage` | Settings → Gates |
| `src/core/features/settings/contributions/views.ts` | `'gates'` in `settingsPageTabSchema` | Settings tab id |
| `src/core/features/settings/browser/search/settings-search.ts` | `+gates` search entry | Every settings tab needs a search entry |
| `src/core/manifests/shared/memento-catalog.ts` | `+gatesProjectPrefsMemento`, `+gatesPrefsIndexMemento` | Per-project rigor override and test command |
| `src/core/manifests/shared/command-catalog.ts`, `src/core/manifests/browser/scope-catalog.ts` | `+GATES_COMMAND_DEFS`, `+GATES_WINDOW_COMMAND_DEFS` | `gates.openJobVerification({ jobId })`, so other slices open the modal without importing this one |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | `'gates.openJobVerification'` handler (`openModal`) | Window-scope commands must be implemented here |
| `package.json` (desktop), `pnpm-lock.yaml` | `@ninebrains/brain-core` workspace dependency | The runner, rigor resolver and verification service type against the Brain |

## 11. Brain wiring (W5 `brain`, Phase 2)

| File | What | Why |
|---|---|---|
| `src/main/bootstrap/boot/phases/services.ts` | `await createNinebrainsServices({...})` from `boot/ninebrains/` (adds `hostDependencies`); `resolveLaneLaunch` late-binds to `ninebrains.resolveLaneLaunch(id, upstream)` | One composition root for lanes, Brain, packs, planner, supervisor |
| `src/main/bootstrap/boot/wiring.ts` | `brain`, `packs`, `planner` from `services.ninebrains` | Real services instead of the fallbacks |
| `src/core/features/conversations/node/tui-conversation-provider.ts` | `resolveLaneLaunch` also receives `{ extraArgs, autoApprove, cwd }` | The Brain guards the full flag list (SEC-12) and scopes the sandbox to the cwd |
| `src/core/manifests/shared/domain-contracts.ts` | `+[brainDomain]: brainContract` | Register the `brain` contract |
| `src/core/manifests/node/controllers.ts` | `readonly brain: BrainService` + `brain` controller | Serve the `brain` contract |
| `src/core/manifests/shared/memento-catalog.ts` | `+brainSessionsMemento` | Persist Brain sessions |
| `src/core/manifests/shared/command-catalog.ts`, `command-palette-catalog.ts`, `browser/scope-catalog.ts` | `+BRAIN_COMMAND_DEFS`, `+BRAIN_COMMAND_PALETTE_ITEMS`, window scope `+BRAIN_WINDOW_COMMAND_DEFS` | Global STOP command |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | `'brain.stopAll'` handler | Window-scope commands are implemented here |
| `src/main/host/chromium-command-line.ts` | `use-mock-keychain` when `NINEBRAINS_E2E=1` | e2e runs never touch or prompt for the real login keychain |
| `electron.vite.config.ts` | `copyBrainMcpPlugin` → `out/main/brain-mcp/` | Bundle the brain-mcp shim like the adapter assets (SEAMS §3.6) |
| `electron-builder.config.ts`, `electron-builder.canary.config.ts` | `asarUnpack` `out/main/brain-mcp/**` | Electron-as-Node runs the shim from a real file |
| `package.json` (desktop) | `e2e:brain` script | The fan-out demo |
| `src/main/bootstrap/boot/phases/services.ts` | Also passes `appSettings`, `previewServers` and a late-bound `notifications` getter to `createNinebrainsServices` (W7 integration) | The gates: rigor settings, a lane's preview URL, blocked-job notifications. The notification service is built after the call |
| `src/main/bootstrap/boot/wiring.ts` | `gates` from `services.ninebrains` (W7 integration) | The Job verification modal gets the real service instead of the "unavailable" fallback |

Ninebrains files also touched: `lanes/node/{lane-ports,lane-service,agent-feed,ninebrains-services}.ts`
(Brain port, job override, `activeJobId`, launch release, hook detail), `lanes/browser/grid/{lanes-view,lane-cell,lane-side-panel}.tsx`
and `lanes/browser/lane-terminal.tsx` (drawer, side-panel source, badge), `lanes/api/lane-side-panel.ts` (`badge`),
`packs/node/packs-service.ts` + `app-identity/api/fork-flags.ts` (`USER_PACKS_ENABLED`, SEC-26),
`e2e/harness.mjs` (`--use-mock-keychain`, `NINEBRAINS_E2E`, extra env), `tooling/fake-agent/src/steps.mjs`
(`{{prompt:<regex>}}` in `callTool` args).

## 12. Daily-use fixes (W7 `w7/daily-use`)

| File | What | Why |
|---|---|---|
| `src/core/manifests/shared/command-catalog.ts` | `+PLANNER_COMMAND_DEFS` | The `planner.open` command |
| `src/core/manifests/shared/command-palette-catalog.ts` | `+PLANNER_COMMAND_PALETTE_ITEMS` | "Open Planner" in the command palette |
| `src/core/manifests/browser/scope-catalog.ts` | Window scope gains `PLANNER_WINDOW_COMMAND_DEFS` | `planner.open` works from any view |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | `'planner.open'` handler: the given, current or first project's canvas | Window-scope commands are implemented here |
| `src/main/host/menu.ts` | An **Agents** submenu from `agentStopMenuItems({ accelerator: true })`; rebuilt on `onAgentStopStateChange` | SEC-30: STOP and Clear STOP answered in main, so they work with a hung renderer |
| `src/main/host/tray.ts` | The tray menu is built by `buildTrayMenu()` and gains the STOP items; rebuilt on the latch | Same |

Ninebrains files also touched: `lanes/api/{lane-model,contract,index}.ts` (`runMode`, `roleId`,
`setLaneMode`), `lanes/node/{lane-service,wire-controller}.ts`,
`lanes/browser/grid/{add-lane-form,lane-header,lanes-view}.tsx`, `brain/api/*` (lane run mode from
the lanes api, `unattendedBudgets`), `brain/node/{brain-service,dispatcher,unattended}.ts`,
`brain/browser/{brain-drawer,use-brain}.tsx`, `brain/contributions/lanes-drawer.ts`,
`packs/api/{contract,index}.ts` (`setSecret`, `clearSecret`, `storedInApp`, role provider/model),
`packs/node/{packs-service,secrets,wire-controller}.ts`, `packs/browser/packs-view.tsx`,
`main/bootstrap/boot/ninebrains/{create-ninebrains-services,keychain-secret-resolver}.ts`.

## 13. Git hardening against lane-written repo config (T36, `w7/sec-review-fixes`)

A lane can write its repo's config and `info/attributes`, and upstream runs git against lane
worktrees unsandboxed (THREAT-MODEL T36). Each helper gains one import and one
`hardenGitExec(…)` wrap. The logic lives in the new `hardened-git.ts`.

| File | What | Why |
|---|---|---|
| `packages/core/src/runtimes/git/node/exec/git-exec.ts` | `createGitExec` returns `hardenGitExec(createBoundExec(…), 'user-write')` | The git worker: automatic `status` on every watch event, the diff/blame/log views, and user-initiated commit, push and pull (these keep the user's hooks) |
| `packages/core/src/runtimes/workspace-registry/node/git-context.ts` | The registry exec's inner `createBoundExec` wrapped with `'app-write'` | The automatic scan's `status` and `diff`, and app-driven create/update/delete/fetch/push: no hooks, no repo `core.sshCommand` |
| `packages/core/src/services/exec/node/git-exec.ts` | `createNonInteractiveGitExec` wrapped with `'app-write'` | `measure-usage` and `worktree-path-safety` |
| `packages/core/src/runtimes/workspace-registry/node/inspect-path.ts` | The inline `rev-parse` exec wrapped with `'app-write'` | Runs on every path the registry inspects |
| `packages/core/src/runtimes/workspace-registry/node/update-worktree.ts` | `fetch` gains `--refmap=` | The fetch also updated `refs/remotes/<remote>/*` and raced the create path's background `fetch --prune` ("incorrect old value provided"). The hardening's extra filter-listing process made the race deterministic in `update-worktree.contract.test.ts`. The fetch only needs its private `refs/emdash/update/<uuid>` ref |
| `packages/core/src/runtimes/git/node/exec/git-exec.test.ts`, `.../workspace-registry/node/git-context-env.test.ts` | `T36` real-git describes appended | Proof per helper kind, with controls |

Ninebrains files also touched: `exec-runs/api/node/{sandbox-settings,run-supervisor}.ts` and
`brain/node/launch-config.ts` (the T36 write deny).

## 14. Model routing (W7 `routing`, wave 1)

Append-only registrations. Lever B was behind the fork flag `MODEL_PROFILES_ENABLED`
(`app-identity/api/fork-flags.ts`, a Ninebrains file: `import.meta.env.DEV`, so on in dev builds
and off in release builds) until 14b, which replaces it with a user setting.

| File | What | Why |
|---|---|---|
| `src/core/manifests/shared/domain-contracts.ts` | `+[routingDomain]: routingContract` | The `routing` wire contract (Settings → Models) |
| `src/core/manifests/node/controllers.ts` | Optional `routing?: RoutingService` on the context + `routing` controller entry (disabled service when absent) | Key parity without requiring the service |
| `src/main/bootstrap/boot/wiring.ts` | `routing: services.ninebrains.routing` | The real service from the composition root |
| `src/core/features/settings/contributions/views.ts` | `'models'` in `settingsPageTabSchema` | Settings tab id |
| `src/core/manifests/browser/settings-page-contributions.ts` | `+modelsSettingsPage` | Settings → Models |
| `src/core/features/settings/browser/search/settings-search.ts` | `+models` search entry | Every settings tab needs a search entry |

Ninebrains files also touched: `exec-runs/api/node/{types,run-env,run-supervisor,claude-print,codex-exec,redact}.ts`,
`brain/node/{launch-config,unattended,dispatcher,brain-service,brain-db}.ts`, `lanes/{api/lane-model,api/contract,node/lane-service,node/lane-ports,node/wire-controller}.ts`,
`lanes/browser/grid/{lane-header,add-lane-form}.tsx`, `packs/{api/pack-schema,api/launch,api/contract,node/resolve-launch,node/packs-service}.ts`,
`main/bootstrap/boot/ninebrains/create-ninebrains-services.ts`, `packages/brain-core` migration 3 (`model_profiles`),
and `tooling/fake-agent/src/events.mjs` (`apiKeySource` follows `ANTHROPIC_API_KEY`, as the real CLI).
New files: `src/core/features/routing/**`, `src/main/bootstrap/boot/ninebrains/routing-launch.e2e.test.ts`,
`src/renderer/tests/browser/routing-screenshots.test.tsx`, `docs/screenshots/routing-*.png`,
`docs/research/VENDORS.md`, `docs/guide/models.md`.

### 14a. Reviewer routing wired (W7 `w7/routing-wave2`, R4, decided 2026-09-15)

The reviewer pin reuses the existing app-settings mechanism (14's Settings → Models page; §10
already registered `ninebrains.gates` on this same inherited file). No new wire contract.

| File | What | Why |
|---|---|---|
| `src/core/manifests/shared/settings-contributions.ts` | `+'ninebrains.routing': routingSettingsContribution` | The reviewer pin (`reviewerProfileId`), read by `reviewer-route.ts` |

Ninebrains files touched: `exec-runs/api/node/types.ts` (`ExecRunSpec.reviewerRoute`),
`exec-runs/api/node/run-supervisor.ts` (routes a `reviewer` preset on `reviewerRoute`, refuses a
spec that mixes it with `routing`), `routing/node/routing-service.ts` (`prepareReviewerRoute`),
`gates/node/capabilities/spawn-reviewer.ts` (`ReviewerRoute.routing`, `deps.route` may now be
async), `main/bootstrap/boot/ninebrains/reviewer-route.ts` (reads the pin, calls
`prepareReviewerRoute`), `main/bootstrap/boot/ninebrains/create-ninebrains-services.ts` (wires
`deps.appSettings.get('ninebrains.routing')`, folding `MODEL_PROFILES_ENABLED` in before
`reviewer-route.ts` ever sees a pin), `routing/browser/models-settings-view.tsx` (the "Reviewer
model" picker).

New files: `routing/contributions/settings.ts`,
`main/bootstrap/boot/ninebrains/reviewer-route.test.ts`.

### 14b. Lever B reaches release builds (T47, `w8/routing-ux`, 2026-09-15)

No inherited-file registrations: `ninebrains.routing` was already registered (14a), so this pass
only adds a field to its schema and changes how existing Ninebrains files read it. No table row.

Ninebrains files touched: `app-identity/api/fork-flags.ts` (`MODEL_PROFILES_ENABLED` → always
`true`), `routing/contributions/settings.ts` (`+profilesEnabled`, default `false`),
`routing/node/routing-service.ts` (`RoutingServiceDeps.enabled` → a live `() => boolean |
Promise<boolean>` resolver, read fresh on every call instead of captured once at construction),
`main/bootstrap/boot/ninebrains/create-ninebrains-services.ts` (the `profilesEnabled()` closure
read from `deps.appSettings`, used for both `routing`'s `enabled` and the reviewer route's fold),
`lanes/node/{lane-ports,lane-service,ninebrains-services}.ts` (the client-side
`modelProfilesEnabled` fast-fail becomes the same kind of live resolver, so it can't accept an
`authProfileId` the now-live `prepareLaunch` check would then refuse), `main/bootstrap/boot/ninebrains/reviewer-route.ts`
(doc comment only, no behavior change).

New files: `routing/browser/profiles-enabled-toggle.tsx` (the Settings → Models toggle),
`routing/contributions/settings.test.ts`.

## 15. UI jobs and the test command (W7 `w7/self-heal-e2e`)

| File | What | Why |
|---|---|---|
| `src/core/manifests/node/controllers.ts` | `gates?: GatesWireService` (verification plus project prefs) and the `unavailableGatesWireService` fallback | Settings → Gates reads and saves the per-project test command over the existing `gates` domain; `wiring.ts` is unchanged |
| `src/core/features/settings/browser/components/SettingsPage.tsx` | `navItemFor('packs')`, `navItemFor('gates')` in the sidebar | Both pages were registered contributions, but the fixed sidebar list left them out, so neither could be opened |

Ninebrains files also touched: brain-core `types.ts` and `protocol/{ops,execute,scope}.ts`
(`gateKind`, SEC-08 agent kinds), brain-mcp `tools.ts`, `gates/api/contract.ts`,
`gates/node/{project-prefs-service,wire-controller}.ts`, `gates/node/runner/{gate-registry,gate-runner}.ts`,
`gates/node/capabilities/run-command.ts` (a gate command may run in a lane worktree root itself),
`gates/browser/{gates-settings-view,test-command-section}.tsx`, `planner/api/{schema,index}.ts`,
`planner/node/{ports,brain-plan-target,planner-service}.ts`, `brain/api/contract.ts`,
`brain/node/brain-service.ts`, `main/bootstrap/boot/ninebrains/create-ninebrains-services.ts`,
`e2e/{harness,brain-fanout.e2e,self-heal.e2e}.mjs`.

## 16. Tests-gate project settings (W7 `w7/testsgate-prefs`)

The only upstream (forked-from-Emdash) file changed is `README.md`, logged in its §4 row. `gates/**`
(beyond `capabilities/`) and `main/bootstrap/boot/ninebrains/**` are already Ninebrains-only (§ New
Ninebrains-only files below), so the feature itself landed entirely inside files this fork owns:

- `gates/api/contract.ts`: `gatesProjectPrefsViewSchema` gains `rigorLevel`, `allowNetwork`,
  `allowUnsandboxed`; new `setProjectSettings` op.
- `gates/node/project-prefs-service.ts`: `setProjectSettings`, and `getProjectPrefs`/
  `setTestCommand` now also return the new fields.
- `gates/node/wire-controller.ts`: wires `setProjectSettings` into the existing `gates` domain
  controller (no new domain registration, so `manifests/*` needed no change this time).
- `gates/node/rigor/project-prefs.ts`, `gates/contributions/mementos.ts`: `ProjectGatePrefs` and
  its memento schema gain `allowNetwork`/`allowUnsandboxed`, both defaulting to false. The memento
  bumps to schema version '2' with a real `up()` migration (not a same-version `.default(false)`)
  so a v1 row stored before this change still reads both flags as strictly `false` in production
  (2026-09-13 security-review fix; SEC-08, `gates/node/rigor/project-prefs-schema.test.ts`).
- `gates/node/rigor/rigor.ts`: `RigorResolver.testsGateSettingsFor(projectId)`.
- `gates/browser/{test-command-section,gates-settings-view}.tsx`: the rigor-override select and
  the two warning-labelled toggles in Settings → Gates.
- `main/bootstrap/boot/ninebrains/create-ninebrains-services.ts`: `createRunCommand`'s
  `projectSettings` hook now resolves the running job's lane worktree to a project id and reads
  `rigor.testsGateSettingsFor` (was previously unwired, so the opt-ins were unreachable).

## New Ninebrains-only files

`NOTICE`, `docs/FORK.md`, `docs/UPSTREAM-PATCHES.md`, `docs/screenshots/w0-rebrand.png`,
`tooling/scripts/check-licenses.mjs`, `tooling/scripts/check-licenses.test.mjs`,
`tooling/scripts/allowlist-exceptions.json`,
`.github/workflows/build-matrix.yml`, `src/core/primitives/app-identity/api/fork-flags.ts`,
`src/main/db/default-path.test.ts`, `src/core/features/exec-runs/**`,
`src/core/features/gates/node/capabilities/**`, `tooling/fake-agent/**` (moved from `spikes/`),
`src/core/features/lanes/**`, `e2e/**`, `docs/screenshots/lanes-grid-*.png`,
`src/core/features/packs/**`, `packages/brain-core/**`, `packages/brain-mcp/**`,
`src/core/features/planner/**`, `src/renderer/tests/browser/planner-screenshots.test.tsx`,
`docs/screenshots/planner-*.png`,
`.github/workflows/release.yml`, `.github/release-notes/install.md`, `docs/RELEASING.md`, `scripts/release/checksums.mjs`,
`scripts/release/checksums.test.mjs`, `scripts/release/release-config.test.mjs`,
`scripts/release/lib/signing.ts`, `src/core/features/gates/**` (beyond `capabilities/`),
`src/main/host/ninebrains/**`, `src/renderer/tests/browser/gates-screenshots.test.tsx`,
`src/renderer/tests/browser/.gitignore`, `docs/screenshots/gates-*.png`, `src/core/features/brain/**`,
`src/main/bootstrap/boot/ninebrains/**`, `src/main/host/mock-keychain.test.ts`,
`e2e/brain-fanout.e2e.mjs`, `tooling/fake-agent/test/interpolate-args.test.mjs`,
`docs/screenshots/brain-*.png`, `src/core/features/planner/contributions/{commands,palette}.ts`,
`src/main/bootstrap/boot/ninebrains/keychain-secret-resolver.test.ts`,
`src/renderer/tests/browser/daily-use-screenshots.test.tsx`,
`docs/screenshots/{lanes-run-mode,lanes-add-lane-role,packs-secrets}-*.png`,
`packages/core/src/services/exec/api/hardened-git{,.test}.ts`,
`packages/core/src/services/exec/node/hardened-git.test-fixtures.ts`,
`e2e/brain-e2e.mjs`, `src/core/features/gates/node/project-prefs-service{,.test}.ts`,
`src/core/features/gates/browser/test-command-section.tsx`.

`.github/workflows/ci.yml`, `.github/workflows/e2e.yml`, `.github/actions/ci-setup/action.yml`,
`tooling/scripts/{check-upstream-patches,pr-hygiene,ci-ok,nx-affected,vitest-flaky-reporter}.mjs`
and their `*.test.mjs` (W7 CI).

`tooling/scripts/bot-pr.mjs` and its test (W7 `w7/verified-bot-pr`): the verified-bot-PR check the
`pr-hygiene` job's upstream-patch step now runs first, so a Dependabot PR can skip that step without
a human writing its row. Exempts only a PR opened by the bot account (from the API, unforgeable)
whose diff (computed locally with git) touches only workflow/composite-action YAML and, in every
hunk, swaps an equal, non-zero count of `uses:` pins one-for-one in place — each removed/added pair
keeps the same indentation, list marker and `owner/repo[/path]`, so only the `@ref` and its trailing
comment can change. Commit-level metadata is deliberately not trusted, since GitHub signs a commit
identically for anyone who pushes it through the Contents/Git Data API with the author email set to
Dependabot's.
Merge guard: `tooling/scripts/{pre-push,require-green,merge-pr}.mjs` and their `*.test.mjs`,
`tooling/git-hooks/pre-push`, `.github/CODEOWNERS` (W7 CI).
Repo hygiene: `.github/dependabot.yml`, `tooling/scripts/sync-labels.mjs` and its test (W7 CI).
Releases: `tooling/scripts/changelog.mjs` and its test; `CHANGELOG.md` (written by
`release:prepare`). `.github/workflows/release.yml` (Ninebrains-only since W4) gained the ref and
`ci-ok` gates, the `channel` input, `--prerelease`, changelog notes, the e2e job and SHA pins (W7 CI).

Retired: `.github/workflows/licenses.yml` (W7 CI). The licence gate runs in `ci.yml`'s `static` job.

Dogfood matrix: `docs/testing/DOGFOOD-MATRIX.md`,
`e2e/{stop-halts-lanes.e2e,lane-run-mode.e2e,lane-from-pack-role.e2e}.mjs` (W7
`w7/dogfood-matrix`).

## 17. Dogfood matrix and e2e (W7 `w7/dogfood-matrix`)

No upstream (Emdash) file was patched for this work. `.github/workflows/e2e.yml` and
`CONTRIBUTING.md` are Ninebrains-only already (see above); adding the three new suites to the
`for suite in ...` list and the suite lists in `CONTRIBUTING.md` needed no patch-log entry beyond
naming the new files, done above under "New Ninebrains-only files".

## 18. Load-flaky tests and the SEC-30 reap hang (W7 `w7/flaky-tests`)

The product fix (T44) is in Ninebrains-only files (`exec-runs/api/node/{process-group,run-supervisor}.ts`).
Two tests inherited from Emdash changed so they pass under the load of a full `nx affected` run; no
assertion changed in either.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/scan/scheduler.test.ts` | "drops a failed watch and retries it from the polling floor" runs on fake timers (`vi.useFakeTimers` + `advanceTimersByTimeAsync`) instead of racing the scheduler's real 25 ms retry with a real-timer poll | Under load the retry re-added the watch before the test observed the dropped state; 12/12 under load after |
| `packages/core/src/runtimes/workspace-registry/node/api/activation.contract.test.ts` | `createRegistryRuntime()` takes an optional `teardownTimeoutMs`; the "deactivate kills sessions, runs teardown exactly once" test gets its own 4 s bound and a 15 s test timeout, while the hanging-teardown test keeps 500 ms | The two tests shared one 500 ms bound tuned for the hanging case; spawning a real PTY shell under load took longer, so a real teardown was cut off as if it hung (3/8 failed under load before, 16/16 after) |

## 19. The welcome screen's Emdash wordmark (W8 `w8/welcome-banner`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/assets/images/ytbanner.webp` | Replaced with the lower band of the same painting, cropped below the wordmark (2048×1152 → 2048×516, 139 KB → 58 KB) | The Emdash wordmark and logo are painted into the image itself, centred and fully legible. `welcome.tsx` renders it at 40% opacity under a gradient mask, which does not hide a mark that is part of the artwork, so every Ninebrains user saw "Emdash" on the welcome screen. The crop keeps the same painting and mood and carries no text. |

The file keeps its upstream name. It is no longer a YouTube banner, but renaming it would churn the
import in `welcome.tsx` for no user-visible gain.

## 20. Two more load-flaky tests (W8 `w8/reap-flake`)

No product code changed. Two tests inherited from Emdash changed so they pass under load; no
assertion loosened in either.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/exec-runs/api/node/run-supervisor.test.ts` | "does not hang a run and reports it when the reap signal fails for an unexpected reason" now scopes its injected `process.kill` throw to the run's own leader pid (learned from the `started` event), instead of throwing on the first negative-pid call system-wide — the same pattern the "STOP-path signal fails unexpectedly" test above it already used | `killAll()` races `terminateGroup`'s real signal chain against a fixed deadline (SEC-30) and can return before that chain's timer-delayed final SIGKILL fires. Under load a *previous* test's trailing SIGKILL landed after this test installed its mock, consuming the one-shot injected throw before the run's own post-close reap — `errors` came back empty (CI trace at `process-group.ts:201`). 10/10 alone, 5/5 whole-file under one parallel whole-file run after |
| `apps/emdash-desktop/src/core/features/browser/browser/browser-webview-events.test.ts` | Every test's `bindBrowserWebviewEvents()` call is now tracked by a `bind()` wrapper and disposed in `afterEach` | `bindBrowserWebviewEvents` schedules real `setTimeout`s for history-state resync, cleared only by its returned `dispose()`. No test awaited those delays out and only one called `dispose()`, so a test's timers outlived it; because every test reuses `browserId: 'browser-1'` and a live session always exists by then, a leaked timer firing mid-test elsewhere wrote a stale webview's `canGoBack`/`canGoForward` over the *current* test's session — a load-dependent flake ("refreshes history state when Electron updates navigation entries after load events" asserted `canGoBack` false before the test itself set it true). 15/15 alone, 6/6 whole-file under two parallel contending runs after |

## 21. Switch contrast under the monochrome accent (`fix/switch-contrast`)

| File | Change | Why |
|---|---|---|
| `packages/ui/src/react/primitives/switch/switch.css.ts` | Unchecked track gets a `border-1` outline (`border-2` on hover) and a `foreground-muted` thumb; checked track and border use `primary-button-background` (`-hover` on hover) and the thumb uses `primary-button-foreground` instead of `foreground` | Section 3 made `accent.9` near-white in dark mode, but the thumb stayed on `foreground` (`#ededed`), so a checked switch rendered as a blank white pill app-wide. The off state had a transparent border on a surface close to the card and read as nothing. Pairing the thumb with the track's own contrast token keeps it legible in every theme, Solarized included |

## 22. Rebrand leftovers: branch prefix and copy (W8 `emdash/bud-fixes-carog`)

Follow-up to section 3. New task branches were still named `emdash/<task>` (and their worktree
folders `emdash-<task>`) because the project settings default said `'emdash'`. User-visible strings
now go through two channel-independent constants. `PRODUCT_NAME` / `APP_NAME_LOWER` gain a
"Canary" suffix, which would have given canary users `ninebrains-canary/` branches.

| File | What | Why |
|---|---|---|
| `src/core/primitives/app-identity/api/app-identity.ts` | `BRAND_NAME = 'Ninebrains'`, `BRAND_SLUG = 'ninebrains'` added | One place for the brand in copy and generated names, same on every channel |
| `src/core/features/projects/contributions/settings.ts`, `src/core/features/settings/browser/components/RepositorySettingsCard.tsx` | Default `branchPrefix` `'emdash'` → `BRAND_SLUG`; the reset-to-default label follows | Task branches were `emdash/<task>`. Defaults resolve live, so installs without a stored prefix switch on upgrade |
| `packages/core/src/runtimes/automations/node/scheduling/scheduler.ts` | Automation run name `emdash-<id>` → `ninebrains-<id>` | That name becomes the run's branch. Literal, because packages cannot import the desktop identity module |
| `src/core/features/settings/browser/components/AccountTab.tsx`, `github-connect-modal.tsx`, `src/core/features/settings/browser/search/settings-search.ts`, `src/core/features/account/node/account-errors.ts`, `src/core/features/workbench/browser/onboarding/sign-in-step.tsx` | "Emdash account" / "Sign in to Emdash" copy → `BRAND_NAME` | Hidden behind `HOSTED_ACCOUNT_ENABLED` today, but must not say Emdash if it returns. Test: `src/core/features/account/node/services/emdash-account-service.test.ts` |
| `src/core/features/settings/browser/agents-page/InstallationOverrideCard.tsx`, `src/core/features/machines/browser/components/host-settings-card.tsx`, `src/core/features/dev-perf/contributions/commands.ts` | "emdash's ability", "emdash data directory", `~/emdash/worktrees` placeholder, "every emdash process" → brand constants | User-visible copy. The placeholder now matches the real default worktree root |
| `src/core/features/workbench/browser/feedback-modal/use-feedback-submit.ts` | Report metadata `Emdash Version:` → `${PRODUCT_NAME} Version:` | Issue reports named the wrong app. Test: `use-feedback-submit.test.ts` |
| `src/main/host/file-logger.ts`, `src/main/host/dev-perf/controller-operations.ts`, `src/main/lib/logger.ts`, `src/core/features/catalog/node/catalog-service.ts` | `emdash.log`, `emdash-diagnostics.log`, `emdash-trace-*.json`, logger name `emdash-main`, User-Agent `emdash-catalog` → `BRAND_SLUG` | File names users attach to bug reports, and the name we send to the catalog host |
| `packages/core/src/workspace-server/versions/index.ts`, `packages/core/src/workspace-server/versions/versions.test.ts` | "update the Emdash app" → "Ninebrains app" | Remote-host upgrade message named the wrong app |
| `packages/plugins/src/integrations/impl/notion/index.ts` | Notion token help "you want Emdash to access" → Ninebrains | User-visible help text |

Left as `emdash` on purpose, because renaming breaks existing users or data: `.emdash.json`,
`EMDASH_*` env vars, secret keys (`emdash-*-token`), database, localStorage and IPC names,
`emdash-file://` and other URI schemes, the tmux `emdash-` prefix, the browser partition,
`TERM_PROGRAM`, the ACP `clientInfo` name, the legacy Emdash importer copy, and the Apache-2.0
attribution.

Release notes: `.github/workflows/release.yml` (Ninebrains-only) renders the new
`.github/release-notes/install.md` into every release, so the Gatekeeper, SmartScreen and Linux
steps and the docs links are on the release page instead of only in `docs/RELEASING.md`.

## 23. First conversation named after its task (`feat/first-conversation-task-name`)

| File | Change | Why |
|---|---|---|
| `src/core/features/tasks/browser/create-task-modal/build-create-task-params.ts` | `buildInitialConversation` takes an optional `taskName` and uses it, trimmed, as the title; blank falls back to `nextDefaultConversationTitle` | Every task opened on a tab called "Claude (1)", which says nothing when several tasks are open. Custom titles do not match the `claude (N)` pattern, so later conversations still number from 1. Test: `build-create-task-params.test.ts` |
| `src/core/features/tasks/browser/create-task-modal/use-create-task-callback.ts` | Passes `state.taskName.effectiveTaskName` (typed or generated) into `buildInitialConversation` | Same. Automation-adopted tasks keep the run's own conversation title |

## 24. Build brain-mcp before the desktop app's tests (`fix/brain-mcp-build-order`)

| File | Change | Why |
|---|---|---|
| `package.json` | `nx.implicitDependencies: ["@ninebrains/brain-mcp"]` | The app runs `packages/brain-mcp/dist` in its build (copied to `out/main/brain-mcp`) and in `brain/node/unattended.test.ts`, but never declared the package, so `^build` skipped it. In any checkout where brain-mcp had not been built (a fresh worktree, a clean clone) the pre-push hook's `nx affected -t test` failed that test with the job ending `failed` instead of `verifying`. An implicit dependency avoids a lockfile change |

## 25. PDF preview in the file editor (`feat/editor-pdf-viewer`)

| File | Change | Why |
|---|---|---|
| `src/core/features/editor/api/browser/renderers/fileKind.ts`, `src/core/features/editor/browser/renderers/types.ts` | New `'pdf'` file kind (`PDF_EXTS`); `pdf` leaves `BINARY_EXTS`; `isBinaryForDiff` still treats it as binary | PDFs opened as "Binary file — no preview available". The text diff must still not load them into Monaco. Test: `src/core/features/editor/browser/renderers/fileKind.test.ts` |
| `src/core/features/files/api/browser/file-content.ts` | New `readFileBlob(ref, { maxBytes, mimeType })` | `readBytes` defaults to a 200 KB cap, which truncates nearly every real PDF. A Blob plus object URL avoids a base64 data URL several MB long |
| `src/core/features/editor/browser/task-editor/file-content-types.tsx`, `src/core/features/editor/browser/renderers/pdf-renderer.tsx` (new) | `PdfPreview` reads up to `PDF_MAX_BYTES` (50 MB) and renders an iframe on a revoked-on-unmount `blob:` URL; distinct "too large" and "could not load" states | In-editor PDF viewing with Chromium's viewer (zoom, search, thumbnails, print) |
| `src/main/host/window.ts` | Main window `webPreferences.plugins: true` | Electron's built-in PDF viewer is an internal plugin and stays off without it. It is Electron's only plugin; `<webview>` guests keep their own prefs, so the in-app browser is unchanged |

## 26. Prompt drop highlight stays on the composer (`emdash/drag-n-drop-5iikf`)

| File | Change | Why |
|---|---|---|
| `src/core/features/tasks/contributions/browser/task-config/initial-conversation-section.tsx` | `usePromptFileDrop` handlers move from the wrapper around the agent selector, toggles and composer onto a plain `div` around `ChatComposer` alone; the wrapper's `bg-accent/10 ring-2 ring-accent/50 ring-inset` drag class and the unused `cn` import are removed | Dragging a file into the Create Task modal drew a square ring around the whole block, cutting across the agent selector and the composer's rounded corners. Section 3 made `accent` near-white, so the ring read as a white highlight spilling over the other controls. The composer already draws its own rounded drag state (`composerShell({ dragActive })`), so it is now the only highlight. Drops on the selector or toggles no longer insert a path; drop on the prompt box |

## 27. Agent status uses `thinking-orbs` (`feat/thinking-orbs`)

| File | Change | Why |
|---|---|---|
| `packages/ui/src/react/components/agent-status/agent-status.tsx` | `working` renders `<ThinkingOrb state="working" size={20}>` and `awaiting-input` renders `state="breathing"`, both `aria-hidden` inside the existing labelled `role="img"` wrapper; theme pinned from `THEME_MANIFEST` polarity via `useOrbTheme()` because the app themes with `.emdark`/`.emlight`, which the orb's `auto` mode cannot see. `idle`, `completed` and `error` keep their static glyphs | Advance Labs standard agent-status indicator (advance-labs `DESIGN.md`, "Agent status"). "Busy" and "needs you" become distinct shapes (orbiting cluster vs closed ring) at list-row size. One component, so every sidebar, tab, palette and automation row changes together |
| `packages/ui/src/react/components/agent-status/agent-status.css.ts` | Hand-rolled nine-dot shimmer keyframes, dot styles and the awaiting-input diamond styles removed | Dead once the orb replaces them; reduced motion is now handled by the library's static frame |
| `packages/ui/package.json`, `pnpm-lock.yaml` | `thinking-orbs@^0.3.1` added (MIT, zero dependencies, React >=18 peer) | Runtime dependency of the change above |

## 28. Usage limit hit: offer to continue in Freebuff (`emdash/freebuff-okr7s`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/runtime/usage-limit-detector.ts` (new) | Per-spawn detector over PTY output: splits lines, strips ANSI (cursor-forward reads as a space, cursor positioning as a line break), fires once. `matchUsageLimit` matches Claude Code's and Codex's own notices, anchored at the line start after an optional TUI glyph | When a subscription ran out mid-task nothing in the app noticed; the user had to spot the notice and switch agents by hand. Anchoring keeps diffs, greps and source that quote a notice from matching. Test: `usage-limit-detector.test.ts` (notices, lookalikes, split chunks, cursor redraws) |
| `packages/core/src/runtimes/tui-agents/api/schemas.ts` | Optional `usageLimit: { message, detectedAt }` on `TuiSessionState` | The sessions live model already reaches the renderer; agent state does not |
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.ts` | `onData` feeds the detector; the notice is held in a `usageLimits` map and merged by `syncSessionState`; cleared on respawn (`onProcess`), eviction (`usage-limit` step) and dispose | `onStateChange` rewrites the whole session cell per chunk, so the runtime owns the flag. Read-only on output: no PTY writes, env or spawn change |
| `src/core/features/conversations/api/browser/conversation-manager.ts` | Observable `usageLimits` map synced from the TUI session list | Renderer state for the banner |
| `src/core/features/conversations/browser/usage-limit-banner.tsx` (new), `conversations-panel.tsx` | Warning banner over the terminal: "Continue in Freebuff" copies a handoff note (task name, notice, read `git status`/`git diff`) and opens a Freebuff conversation in the same worktree; "Install Freebuff" when it is missing; dismissible per detection | Freebuff is free and already a registered provider, but `pty-only` (no prompt argument), so the handoff goes by clipboard |

## 29. PR list hover action no longer covers the row metadata (`emdash/pr-ui-fix-ze8gw`)

| File | Change | Why |
|---|---|---|
| `src/core/features/projects/browser/components/pr-view/pr-row.tsx` | The `RelativeTime` and `PrDiffStat` spans get `transition-opacity group-hover:opacity-0` (and `shrink-0` on the time) | The "Review in Task" button is absolutely positioned over the row's right edge and fades in on hover, but the timestamp and `+N -N` diff stat stayed visible under its translucent `secondary` background, so the three overlapped. Same hover swap as `pr-entry.tsx` and the tab items |

## 30. "New version available" notice, not auto-update (`feat/update-notice`) — superseded

This slice (`src/core/features/release-check/`) was the opt-in *notice* that pointed users at a
manual download. Patch 43 replaced it with the real updater and **deleted** the slice: the
`ninebrains.releaseCheck` setting, the `releaseCheck` Wire domain, the sidebar notice and the
Settings card are gone. The reference is kept so a rebase knows the files were intentionally
removed, not lost. History: the notice was opt-in because SEC-38 allows no unprompted traffic on
first run; that rule still holds, and patch 43's check is packaged-build-only (no first-run
traffic), so it does not violate SEC-38.

## 31. Release 0.2.0 (`release/prepare-0.2.0`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.1.0 → 0.2.0 | Written by `pnpm run release:prepare 0.2.0`; `release.yml` refuses a version that does not match |

## 32. Signed macOS builds must be notarized to pass verification (`emdash/release-system-id7ap`)

| File | Change | Why |
|---|---|---|
| `scripts/release/verify-mac.ts` | New `--expect-notarized` flag (requires `--expected-team-id`): per app bundle, `xcrun stapler validate` and `spctl --assess --type execute` must report `source=Notarized Developer ID` | The release workflow passes it once `CSC_LINK` and notarization credentials exist, so a half-configured signing setup fails the build instead of shipping a release that still warns in Gatekeeper. Unsigned builds run exactly as before. Rollout: `docs/SIGNING.md` |

## 33. New-task terminals re-send a resize the runtime dropped before spawn (`emdash/turnicated-terminals-0yhnw`)

| File | Change | Why |
|---|---|---|
| `src/core/features/conversations/api/browser/conversation-manager.ts` | The TUI connector remembers the last size the pane requested; `handleTuiSessionListChanged` calls `reconcileSize` for running sessions, which re-sends that size once per (`startedAt`, target) when the runtime reports a different `cols`/`rows` | A task created from the Create Task modal mounts its terminal while the worktree provisions, so the pane's resize reaches `tuiAgents.resize` before the PTY exists and is dropped as `not-found`. The agent then spawns at the seeded size, which ignores the ContextBar inset and custom fonts, and draws truncated until a task switch remounts the pane |
| `src/core/features/conversations/browser/conversation-manager.test.ts` | Regression test: a dropped resize is replayed once, and never again once sizes match | Covers the race without a live runtime |

## 34. Freebuff and Codebuff get MCP servers and project context (`emdash/freebuff-connectors-9scgv`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/agent-plugins/api/plugins/helpers/mcp.ts` | New `codebuffMcpAdapter`, a `passthroughMcpAdapter('.agents/mcp.json')` | Both CLIs load MCP servers globally from `~/.agents/mcp.json` in the standard `mcpServers` shape |
| `packages/core/src/services/agent-plugins/api/plugins/helpers/mcp.test.ts` | Write, merge, read and remove tests for the adapter | Covers the file path and key |
| `packages/plugins/src/agents/impl/freebuff/index.ts`, `packages/plugins/src/agents/impl/codebuff/index.ts` | `mcp` capability (`global`, stdio and http) and the adapter as behavior | Freebuff and Codebuff show up as MCP targets instead of unsupported |
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.ts` | Before building the command, best-effort `ensureKnowledgeContext` for the provider's cwd | Freebuff and Codebuff read `knowledge.md` and `AGENTS.md` but not `CLAUDE.md`; a missing `knowledge.md` is seeded from `CLAUDE.md` (else `AGENTS.md`), never overwriting one. `/knowledge.md` is first added to the repo's `info/exclude` (common dir for linked worktrees, resolved by reading `.git` and `commondir`, no `git` spawn) so agents cannot commit the generated copy; written with default permissions |
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.test.ts` | Seeds for freebuff, does not seed for claude | Guards the provider gate |
| `src/core/features/mcp/browser/components/useMcps.ts`, `McpToolbar.tsx`, `src/core/features/mcp/contributions/browser/McpPanel.tsx` | "Seed from Claude" toolbar button: adds freebuff and codebuff to every Claude-synced server, enabled when either CLI is installed | One click reuses the Claude MCP setup; strictly additive, so codex or opencode assignments stay |
| `src/core/features/mcp/browser/mcp-slice.browser.test.tsx` | Button renders, gates on `canSeedFromClaude`, calls the handler | UI coverage |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mcp_seeded_from_claude: { count }` event | Typed telemetry map requires it |
| `agents/integrations/mcp.md`, `agents/integrations/providers.md` | Document the adapter, the seed button and the `knowledge.md` seed | Agent docs match behavior |

New Ninebrains-only files: `src/core/features/mcp/browser/seed-mcp.ts` (+ test), `packages/core/src/runtimes/tui-agents/node/runtime/ensure-context-file.ts` (+ test), `packages/plugins/src/agents/impl/{freebuff,codebuff}/index.test.ts`.

## 35. Option+drag text selection in TUIs that capture the mouse (`emdash/drag-copy-freebuff-s8xer`)

| File | Change | Why |
|---|---|---|
| `src/core/features/terminals/api/browser/pty/pty.ts` | Enable macOS `macOptionClickForcesSelection` so Option+drag forces a text selection even while the TUI runs its own mouse capture | Terminal TUIs (htop, lazygit, vim) grab the mouse, so plain drag selects nothing; Option+drag restores selection without breaking TUI mouse handling (#44) |
| `src/core/features/settings/browser/agents-page/AgentSignInModal.tsx` | Add the same Option+drag affordance hint when an agent sign-in modal hosts a TUI preview | Keeps the selection behavior consistent where a terminal renders inside the modal |

## 36. Keyboard shortcuts for the task context menu (`ninebrains/ripe-points-chew-ghl65`)

| File | Change | Why |
|---|---|---|
| `src/core/features/tasks/contributions/commands.ts` | New `task.rename` (F2), `task.delete` (Mod+Backspace), `task.copyBranchName` (Mod+Alt+C, via a `code()` chord since Alt cannot combine with a printable key token) commands; `task.pin` gains a `Mod+Shift+P` keybinding | Pin, Rename, Archive, Copy branch name and Delete in the task context menu had no keyboard shortcuts; Archive and bulk-delete already did |
| `src/core/features/tasks/browser/task-scope.tsx` | Implements `task.rename` (opens the rename modal), `task.copyBranchName` (copies the checked-out branch name), and `task.delete` (opens the delete modal, deletes, navigates back to the project view if the task was open) in `view.task` scope | Mirrors the existing local handlers in the sidebar/task-list rows so the shortcuts work wherever a task is open |
| `src/core/features/tasks/contributions/browser/task-context-menu.tsx` | Shows a `BoundShortcut` hint next to each menu item | Lets the shared context menu (used by both the sidebar and the project task-list view) surface the new bindings |

## 37. Brand-mark and colored agent-status icons, `thinking-orbs` dependency removed (`ninebrains/loading-state-3hkz5`)

| File | Change | Why |
|---|---|---|
| `packages/ui/src/react/components/agent-status/agent-status.tsx` | `working` now renders a local `WorkingMarkIcon` (the nine-square brand mark, animated as a ring sweep around the eight arm squares) instead of `<ThinkingOrb state="working">`; `awaiting-input` now renders a local `AwaitingInputIcon` (a warning-colored breathing circle) instead of `<ThinkingOrb state="breathing">`. The now-unused `useOrbTheme()`/`THEME_MANIFEST` polarity plumbing from §27 was removed. `idle`, `completed` and `error` are unchanged | Ninebrains' site redesign made the flat, hard-edged nine-square mark the brand identity, and the dotted `thinking-orbs` `working` glyph read as off-brand next to it. Separately, the monochrome `breathing` ring for `awaiting-input` was too easy to miss in a task list next to the working glyph; it is a distinct warning-colored dot again (the pre-`thinking-orbs` behavior, as a circle instead of a diamond). Supersedes §27's approach for these two states; documented as a Ninebrains-only exception (not a change to the shared standard) in advance-labs `DESIGN.md` → Components → "Agent status" and `docs/operating-system/systems/17-agent-status-indicators.md` |
| `packages/ui/package.json`, `pnpm-lock.yaml` | `thinking-orbs` dependency removed | Nothing in Ninebrains renders it anymore |

New Ninebrains-only files: `packages/ui/src/react/components/agent-status/working-mark-icon.tsx` (+ `.css.ts`), `packages/ui/src/react/components/agent-status/awaiting-input-icon.tsx` (+ `.css.ts`).

## 38. Hardstyle theme, and per-task/cross-task activity views (`ninebrains/loading-state-3hkz5`)

| File | Change | Why |
|---|---|---|
| `src/core/primitives/app-settings/api/app-settings.ts` | `Theme` union gains `'emhardstyle'` | New selectable theme id |
| `src/core/features/workbench/contributions/settings.ts` | `themeSchema` enum gains `'emhardstyle'` | The persisted setting must validate and store the new value |
| `src/core/primitives/theme/browser/theme-classes.ts`, `theme-classes.test.ts` | `THEME_CLASS_HARDSTYLE = 'emhardstyle'` added to `THEME_CLASSES` | New theme selector class, kept in convergence with `THEME_MANIFEST` |
| `src/renderer/index.html` | Boot pre-paint script recognizes `'emhardstyle'` and treats it as dark for the splash background/foreground colors | No flash of the wrong theme before the stylesheet loads |
| `src/core/features/settings/browser/components/ThemeCard.tsx` | New "Hardstyle" option (Zap icon) alongside System/Light/Dark | User-facing toggle, same place as light/dark/auto |
| `src/main/host/window.ts` | `applyNativeTheme` treats `'emhardstyle'` as dark for Windows native chrome | Was falling through to the `'system'` branch for the new id |
| `src/main/core/terminal-shell/color-env.ts` | `resolveEffectiveTheme` treats `'emhardstyle'` as dark for `COLORFGBG` | Same class of gap as the native-theme mapping above |
| `src/core/primitives/telemetry/api/telemetry.ts` | `FocusView` gains `'arena'`; `arena_viewed: { from_view: FocusView \| null }` event added | New view needs a telemetry id, same pattern as `lanes`/`planner` |
| `src/core/manifests/browser/browser-contributions.ts` | `+...arenaBrowserContributions.views` | Mount the Arena view runtime |
| `src/core/manifests/browser/view-catalog.ts` (+ `view-catalog.test.ts`) | `+arenaViewDef`; expected ids and the telemetry-event map gain `'arena'` | Register the `arena` view, same pattern as `lanes`/`planner` |
| `src/core/features/workbench/browser/sidebar/left-sidebar.tsx` | New "Arena" sidebar entry (Activity icon), modeled on the existing Automations entry | Global nav entry point for the new cross-task view |
| `src/core/manifests/browser/task-tab-contributions.ts` | `+...pulseTaskTabContributions` | Register the new per-task Pulse tab |
| `src/core/features/tasks/contributions/commands.ts`, `src/core/features/tasks/browser/task-scope.tsx` | New `task.openPulse` command (no keybinding), opens the `pulse` tab via `paneLayout.open('pulse', {})` | Discoverable entry point (command palette) for a tab kind with no per-instance open args, mirroring `task.openBrowser` |
| `src/core/features/tasks/contributions/browser/lifecycle-strip.tsx`, `git-diff-pulse.tsx` (new) | Small presentational components rendering `TaskStore.workspaceLifecycle` and `useTaskGitDiffStats` | Shared by the new Pulse tab and Arena view; live in `tasks`'s own contributions surface because the `core-module-boundaries` lint rule forbids one feature importing another feature's `browser/` internals directly |
| `packages/theme/src/core/codegen/run.ts` | `hardstyleTheme` imported and appended to `ALL_THEMES` | New theme must be included in the generated CSS build |
| `packages/theme/src/__generated__/theme.css`, `semantic.css` | Regenerated by `pnpm theme:build` to include the `.emhardstyle` selector block | Build output, not hand-edited; regenerating after `registry.ts`/`codegen/run.ts` change is required, not optional |

New Ninebrains-only files: `src/core/features/pulse/**` (per-task tab: provider, content, tab contribution), `src/core/features/arena/**` (cross-task view: view def, runtime, dashboard, browser contribution), `src/core/features/tasks/contributions/browser/{lifecycle-strip,git-diff-pulse}.tsx`, `packages/theme/src/themes/hardstyle.theme.ts` (+ its `registry.ts`/`codegen/run.ts` registration and regenerated `__generated__/{theme,semantic}.css`).

## 39. Home tiles and sidebar deep-links to Lanes and Planner (`ninebrains/curly-pumas-wave-vpv1q`)

| File | Change | Why |
|---|---|---|
| `src/core/features/workbench/browser/home-view.tsx` | `HomeMainPanel` is now an observer that adds "Open Lanes" and "Open Planner" action tiles under a separator; arrow-key navigation and the add-project actions are kept, Planner is disabled until a project exists (title falls back to "Add a project first"), and a first-run hint explains where to start | Home previously only offered project actions with no way in that never explained the Lanes/Planner flow; tiles now deep-link into the Lanes view and the Planner on the first project, so first-run discovery works without hunting through the tab strips |
| `src/core/features/workbench/browser/sidebar/left-sidebar.tsx` | New "Lanes" `SidebarMenuButton` (before "Automations", after the "Arena" entry from §38) navigates to `lanesViewDef({})` | A persistent entry point in the sidebar alongside the other Manage views, matching the new home tile |

New Ninebrains-only files: `src/core/features/workbench/browser/home-view.browser.test.tsx`.

## 40. Brain discoverability and a cross-project view (`ninebrains/viral-ai-r9k9c`)

| File | Change | Why |
|---|---|---|
| `README.md` | The Brain feature-table row, the "In this build" bullets for Brain and Planner, and a new "Arena" glossary row now mention Settings discoverability, the Arena cross-project view, and Planner's partial-accept flow; two new screenshot cards in "A closer look" | Docs match the new Settings card, Arena's Brain section, and Planner's partial accept, added below |
| `src/core/features/settings/browser/pages/general-settings-page.tsx` | New "Brain" `SettingsSection` rendering `BrainSettingsCard`; page description mentions the Brain | The Brain becomes discoverable from Settings, not only the Lanes drawer's "Start Brain" button |

New Ninebrains-only files: `src/core/features/brain/contributions/{arena,settings}.ts` (what the Arena and Settings slices reach into the Brain slice for), `src/core/features/lanes/browser/grid/brain-drawer-state.ts` (drawer open/close state, extracted so the Lanes first-run intro can open it too, without a circular import), `src/core/features/planner/browser/canvas-model.test.ts`, `src/core/features/settings/browser/components/BrainSettingsCard.tsx`.

## 41. Release 0.2.1 (`chore/release-0.2.1`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.0 → 0.2.1 | Written by `pnpm run release:prepare 0.2.1`; `release.yml` refuses a version that does not match |

## 42. Boot splash uses the website's loading mark (`ninebrains/loading-55uqq`)

| File | Change | Why |
|---|---|---|
| `src/renderer/index.html` | Boot splash: the old radial logo and "ninebrains" wordmark are replaced by the website's nine-square `#intro` mark, centred and sized the same (`clamp(96px, 12vmin, 120px)`); the indeterminate progress bar is replaced by `WorkingMarkIcon`'s clockwise arm sweep and core pulse, starting at 1.2s (when the bar used to appear); static under reduced motion. Theme background/foreground tokens are kept, not the site's `#000`/`#fafafa` | The splash still showed the retired branding; the app's first paint now matches the site, and keeping the theme colours avoids a flash when the splash hands off |

## 43. Clean Artifacts cleans artifacts; archived worktrees expire after 30 days (`ninebrains/archived-uxcqd`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/api/contract.ts`, `packages/core/src/runtimes/workspace-registry/api/errors.ts`, `packages/core/src/runtimes/workspace-registry/api/index.ts`, `packages/core/src/runtimes/workspace-registry/api/schemas/usage.ts` | New `cleanArtifacts` host verb with its input, result and error schemas | The worktree page's Clean Artifacts button had no verb that removed only ignored files |
| `packages/core/src/runtimes/workspace-registry/node/runtime.ts`, `packages/core/src/runtimes/workspace-registry/node/api/controller.ts` | `cleanArtifacts`: under the per-workspace claim, deactivate (sessions + teardown), then remove ignored roots under the worktree writer lock; worktrees only | Same locking and deactivation as `deleteWorktree`, so nothing holds the files being removed |
| `packages/core/src/runtimes/workspace-registry/node/measure-usage.ts`, `packages/core/src/runtimes/workspace-registry/node/copy-artifacts.ts` | `listIgnoredArtifactRoots`, `resolvePatternMatches`, `isSafePattern` exported | The clean removes exactly what `measureUsage` reports as reclaimable and keeps `preservePatterns` matches with the same resolver the copy uses |
| `src/core/features/workspaces/api/wire-contract.ts`, `src/core/features/workspaces/node/wire-controller.ts`, `src/core/features/workspaces/node/workspace-mutation-service.ts`, `src/core/features/workspaces/api/node/operations/workspace-removal.ts` | Desktop `archive` mutation (and `archiveWorkspaceThroughRegistry`) replaced by `cleanArtifacts` | `archive` ran `git worktree remove --force` while the dialog promised "the worktree and its tasks stay intact" |
| `src/core/features/workspaces/contributions/browser/workspace-detail-page.tsx` | Clean Artifacts calls `cleanArtifacts`; dialog copy states what stays; toast reports removed and kept roots | The UI says what the action does |
| `src/core/features/workspaces/node/operations/list-project-workspaces.ts` | `canCleanArtifacts` only for registered worktrees | The verb refuses repository roots, whose ignored files are the user's own |
| `src/main/bootstrap/boot/phases/services.ts` | Hourly `sweepArchivedWorktrees` periodic sweep | Worktrees of tasks archived over 30 days are removed; branch and mirror row stay, so Restore replays the creation |
| `src/core/features/tasks/contributions/settings.ts`, `src/core/primitives/app-settings/api/app-settings.ts`, `src/core/features/tasks/api/browser/hooks/useTaskSettings.ts`, `src/core/features/settings/browser/components/TaskSettingsRows.tsx`, `src/core/features/settings/browser/pages/general-settings-page.tsx` | `tasks.cleanUpArchivedWorktrees` setting (default on) and its General settings row | An off switch for the automatic removal |
| `src/core/features/workspaces/node/wire-controller.test.ts`, `src/core/features/workspaces/node/workspace-mutation-service.test.ts` | Tests follow the `archive` → `cleanArtifacts` rename | |

New Ninebrains-only files: `packages/core/src/runtimes/workspace-registry/node/clean-artifacts.ts` (+ test),
`src/core/features/tasks/node/archived-worktree-cleanup.ts` (+ `.db.test.ts`).

## 44. Signed auto-update with our own Ed25519 key (`ninebrains/auto-update-*`)

The diy updater replaces both electron-updater and patch 30's notice. `UPDATES_ENABLED` is `true`.
The trust anchor is an Ed25519 key pair: `scripts/release/sign-update-digest.mjs` signs the
release's `SHA256SUMS.json` with the private key (repo secret `NINEBRAINS_UPDATE_SIGNING_KEY`),
and the app verifies that signature against the public key baked into the build. Marking patches 30
dead and pulling electron-updater out is what made the check match what the release actually signs
(THREAT-MODEL SEC-36). See `docs/RELEASING.md` → In-app updates and `agents/risky-areas/updater.md`.

| File | Change | Why |
|---|---|---|
| `src/core/primitives/app-identity/api/update-signing-key.ts` (new) | Embedded Ed25519 public key for update signatures | The only identity an update must match; a hijacked release or feed cannot satisfy it |
| `src/main/host/updates/feed.ts` | Reads `api.github.com/repos/Advance-Labs/ninebrains/releases/{latest\|a canary scan}` (unauthenticated), reduces to SemVer-newer releases for the app's channel, maps a release to its platform artifact and signed `SHA256SUMS.json` | The feed is GitHub Releases; nothing else (no R2, no first-run traffic on dev builds) |
| `src/main/host/updates/integrity.ts` | Derives, encodes and verifies the Ed25519 signature over the release's checksum JSON | Byte-for-byte trust gate before a download is offered |
| `src/main/host/updates/download.ts` | Streams the selected installer or checksum to disk with size + hash checks | Never holds the whole file in memory; partial download is discarded |
| `src/main/host/updates/staging.ts` | Stages artifacts under the userData cache dir with a marker (`requestedAt`, `installKind`, `signature`); `isSafeArtifactName` limits names to a plain basename; clear-by-name never trusts the marker's stored path | Path-safety for artifacts that come from a network feed (write path and delete path both derive from the validated artifact name) |
| `src/main/host/updates/apply/index.ts` | Applies a staged update on next launch: replaces the `.app` or AppImage/`.deb` for mac/Linux, relaunches; Windows spawns the staged NSIS installer from `will-quit` (`electron-builder` `runAfterFinish: true` restarts it) | Running binaries cannot swap themselves; the user's **Restart now** is the moment of truth |
| `src/main/host/updates/update-service.ts` | Owns check → offer ⇒ download → stage ⇒ verify → apply-on-launch state; `initialize` applies a pending update once, right after the main window is up, then relaunches | Boot stays window-first; the updater never runs before the app is usable |
| `src/core/features/updates/` (new; `api/`, `node/`, `browser/`) | Wire domain over the update service; bottom-right pill ("Download now", then "Restart now"), sidebar is untouched | The only UI surface; idle splits idle/"Download" and never auto-installs |
| `scripts/release/sign-update-digest.mjs` (+ test) | Signs the release's `SHA256SUMS.json`; the `release` job in `release.yml` runs it and fails closed when the secret is unset | One signing gate in the whole pipeline |
| Deletions | `src/core/features/release-check/`; `dev-app-update.yml` / `dev-app-update.canary.yml`; the builder configs' publish provider (now `publish: null`) | Anything that could feed or patch the app outside the signed path is gone |
| `src/renderer/tests/browser/workspace-view-slots.test.tsx` | Stubs `UpdateStatusPill` alongside the sidebar, window scope and layout stubs | The titlebar now renders the pill, and this test replaces `@emdash/ui/react/primitives` with a `Toaster`-only factory, so the pill's `Button` import could not link and the file failed to import at all |

New Ninebrains-only files: `src/core/primitives/app-identity/api/update-signing-key.ts`,
`src/core/features/updates/**`, `src/main/host/updates/{feed,integrity,download,staging,update-service,version,types}.ts`,
`src/main/host/updates/apply/**`, `apps/emdash-desktop/scripts/release/sign-update-digest.mjs`,
and their tests.

## 45. Agent docs map gains a `plans/` section (`ninebrains/auto-update-*`)

Staged build plans that span several PRs need a home agents can find. The first one documents how
TUI agent sessions already survive the app closing, and what is missing before that can be the
default.

| File | Change | Why |
|---|---|---|
| `agents/README.md` | Adds a `plans/` entry to the directory layout, pointing at `agents/plans/detached-sessions.md` | The docs map is how agents discover topic pages; an unlisted plan does not get read |

New Ninebrains-only files: `agents/plans/detached-sessions.md`.

## 46. Easier-to-read terminal font (`ninebrains/text-changes-zewlr`)

| File | Change | Why |
|---|---|---|
| `src/core/features/settings/browser/components/TerminalSettingsCard.tsx` | Adds bundled Atkinson Hyperlegible Mono under an always-visible "Easier to read" font group and explains its softer, distinctive letter shapes | The installed-font picker only surfaced fonts already present on the host, so users who need less square, more distinguishable terminal text had no reliable built-in option |
| `src/renderer/main.tsx` | Loads the variable font's normal and italic CSS | The font must be available to xterm on every supported host and retain ANSI italic styling |
| `package.json` (desktop), `pnpm-lock.yaml` | Adds `@fontsource-variable/atkinson-hyperlegible-mono` 5.3.0 (OFL-1.1) | Bundles the fixed-width accessibility font without relying on an OS font installation |

## 47. Gate tmux on the binary being available (`ninebrains/auto-update-*`)

Requesting tmux on a host where the `tmux` binary is not installed used to fail the session
outright (`/bin/sh -c 'tmux has-session … || tmux new-session …'` exits non-zero). This is T1 of
`agents/plans/detached-sessions.md`: a missing binary now degrades to a plain PTY instead.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/tasks/api/node/task-session-launch-context.ts` | The launch context's `Promise.all` now also resolves tmux availability per host via `runtime.data.hostDependencies.resolver.resolve({ id: 'tmux' })` (a lookup failure or thrown error is treated as absent, never a hard error); `resolveSessionTmux` is called with `tmux.value && tmuxAvailable`; the result carries an optional `tmuxWarning` computed by the new `resolveTmuxWarning` helper | `resolveSessionTmux` stays pure and synchronous; the async availability check happens once, in the resolver's existing `Promise.all`, and is resolved against the session's own host so SSH hosts consult their own machine |
| `apps/emdash-desktop/src/core/features/tasks/node/task-session-launch-context.test.ts` | Adds a `tmux availability gate` suite covering: binary present, binary absent (falls back to plain PTY with `tmux_missing`), local Windows (unchanged, `tmux_unsupported_on_windows`), remote host (resolved against that host), and a dependency-lookup failure (treated as absent) | Covers the five acceptance rows from the plan's T1 |
| `packages/core/src/services/pty/api/local-spawn.ts` | `LocalPtySpawnWarning` gains `'tmux_missing'`; new exported `resolveTmuxWarning({ requested, available, isLocalWindows })` picks between no warning, `tmux_missing`, and `tmux_unsupported_on_windows` | The renderer needs to tell "install tmux and it will work" apart from "your OS cannot run tmux" |
| `packages/core/src/services/pty/api/local-spawn.test.ts`, `packages/core/src/services/pty/api/index.ts` | Unit tests for `resolveTmuxWarning`; re-exports it alongside the existing local-spawn exports | |

No new Ninebrains-only files.

## 48. Regression tests lock in the detach-not-kill tmux guarantee (`ninebrains/auto-update-*`, T4)

`detached-sessions.md` T4: the guarantee that quitting the app leaves tmux-backed TUI agent
sessions running is currently implicit in what `dispose()`/`runQuitCleanup()` happen not to do.
These tests fail if a future change wires a tmux `kill-session` into either path.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.test.ts` | New test: `TuiAgentsRuntime.dispose()` on a tmux-backed session kills the pty client but never calls `tmux kill-session` | Locks in that quit detaches, not destroys, the tmux server so the agent keeps working while the app is closed or updating |
| `apps/emdash-desktop/src/main/bootstrap/shutdown.test.ts` | New test + a `vi.mock` of `@emdash/core/services/pty/api`'s `killTmuxSession`: `runQuitCleanup()` never calls it | Guards the shutdown phase list itself, in case a future phase reaches for a direct tmux kill instead of delegating to `runtimes.dispose()` |

## 49. Brain reachable before its lanes; Planner has a way back (`ninebrains/issues-dro93`)

| File | Change | Why |
|---|---|---|
| `src/core/features/lanes/browser/grid/lanes-view.tsx` | The Brain drawer's `projects` prop falls back to every open, available project (new `openProjects()`) when no lane has named one | The prop was derived from lanes in the current tab, so on a fresh install it was empty and every Brain action — Start Brain, Plan — was disabled. The orchestrator was gated behind the lanes it exists to hand work to |
| `src/core/features/brain/browser/brain-drawer.tsx` | The two disabled-state tooltips say "Open a project first", not "Add a lane to this tab first" | A lane is no longer what the buttons are waiting for |
| `src/core/features/brain/browser/titlebar-controls.tsx`, `src/core/features/brain/contributions/planner-controls.ts` | `BrainStopButton` extracted from `BrainTitlebarControls` and exported for the Planner | The STOP lived inside the lanes titlebar, so it did not exist in any other view |
| `src/core/features/planner/browser/planner-view.tsx` | Titlebar becomes a `Lanes / Planner` breadcrumb with a working back button, plus the global STOP | Only Lanes knew how to reach the Planner, so the trip was one-way; with the sidebar collapsed it was a dead end, and a running plan had no stop control |
| `src/core/features/arena/browser/arena-dashboard.tsx` | `sm:grid-cols-2` → `grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]`, `min-w-0` on the card root; header renamed to "Activity" | The viewport breakpoint decided the track count while the panel decided the width; `PageLayout`'s scroller sets `overflow-x: hidden`, so the second column was clipped with no way to scroll to it |
| `src/core/features/workbench/browser/sidebar/left-sidebar.tsx` | Sidebar entry renamed Arena → Activity (label and `aria-label`) | The view lists live state of every running agent; the name promised a competition. The view id stays `arena`, so telemetry's `FocusView` union and the view catalog are untouched |
| `src/core/features/brain/node/brain-service.ts` (+ test) | `gatesConnected` is true when `verification: 'external'`, not only when a `gateRunner` is passed | The desktop composition root wires gates externally and passes no `gateRunner`, so every shipped build showed a "gates off" badge claiming finished work was unverified while verification ran fine |
| `src/main/host/updates/feed.ts` (+ test) | New `isCanaryChannel()` replaces three `channel === 'canary'` comparisons (feed URL, list-vs-single parse, release filter); the no-digest warning logs the call's channel instead of the build constant | `UPDATE_CHANNEL` ships as `v1-canary`, which none of the three matched, so a canary build fetched `/releases/latest` (prereleases excluded), parsed that single release as a list, and would have offered itself a stable build. The tests passed because every case called the feed with the bare `canary` no build sends; the new one binds to `app-identity.canary.ts` |
| `docs/UPSTREAM-PATCHES.md` | Removed a stray `<<<<<<< HEAD` line above section 43 | Committed to main in an earlier merge of this log; it has no matching `=======` or `>>>>>>>` |

## 49. Tighten the detach-not-kill assertion to match the verb, not the argv (`ninebrains/auto-update-*`)

Follow-up to patch 48. The guard asserted `not.toHaveBeenCalledWith('tmux', ['kill-session', '-t',
'=<name>'])`, which only catches a regression that kills the session with that exact argv. A kill
issued with a bare name, a `$id` target or an extra flag would have slipped past a test whose whole
job is to notice it.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.test.ts` | The dispose guard now matches `expect.arrayContaining(['kill-session'])` on any `tmux` invocation instead of one exact argv | Matching the verb rather than one exact target form means any shape of regression trips it; the positive eviction assertions above it keep their exact argv, which is correct for asserting a specific call was made |

No new Ninebrains-only files.

## 50. macOS auto-update could never finish (`ninebrains/update-restart-loop`)

In-place install applied the update, then failed on cleanup and reported the whole install as
failed. The app never relaunched, the pill fell back to "Restart now", and each retry swapped the
already-updated bundle again, stranding another copy of it (1.5 GB after four attempts on the
reporter's machine). Deterministic on every Mac, not a race.

| File | Change | Why |
|---|---|---|
| `src/main/host/updates/apply/index.ts` | After the bundle swap succeeds, removing `rollbackDir` and `stagingDir` is best effort (`discard()`), never fatal | `rollbackDir` is the bundle the running process executes from. macOS will not unlink a live binary or the open `app.asar`, so the recursive walk leaves them and the final `rmdir` returns `ENOTEMPTY`. That throw sat on the success path, so it rejected an install that had already completed |
| `src/main/host/updates/apply/index.ts` | New `sweepLeftoverUpdateDirs(root)`: removes `.ninebrains-rollback-*` and `.ninebrains-update-*` beside the bundle, skipping anything still held | The old bundle can only be deleted once it is no longer running, i.e. from the next boot |
| `src/main/host/updates/update-service.ts` | Calls the sweep at boot, macOS only, when `applyPendingUpdateAtBoot` did not ask for a relaunch | By then the new bundle is the running one. Linux renames its `.part` over the target and Windows hands off to NSIS, so neither leaves anything behind |
| `src/main/host/updates/utils.ts` (+ new test) | `formatUpdaterError` treats only a numeric `statusCode`/`status` as HTTP; a Node `code` is reported as itself | `err.code` was folded in with the HTTP status, so the `ENOTEMPTY` above was logged as "Update request failed with HTTP ENOTEMPTY" — a filesystem bug reported as a network one, which is where the diagnosis went first |
| `src/main/host/updates/apply/index.test.ts` | Sweep tests, plus a darwin-gated test that mocks `fs.rm` into the real `ENOTEMPTY` and asserts the install still resolves and the bundle still swapped | Verified to fail against the pre-fix cleanup with the same error the shipped build produced. The node suite runs on Ubuntu in CI, so the swap test is gated rather than skipped by accident |

## 51. Notification pruning has never run (`ninebrains/notifications-prune`)

| File | Change | Why |
|---|---|---|
| `src/core/services/notifications/node/sqlite-store.ts` | `prune`'s overflow query gains an explicit `.limit(NO_LIMIT)` before `.offset(maxRows)` | SQLite accepts OFFSET only inside a LIMIT clause, so the bare `.offset()` compiled to `ORDER BY … OFFSET ?` and threw `near "offset": syntax error` on every call. `NotificationService.prune` turns a store failure into a `warn`, so the only symptom was one log line at boot and a `notifications` table that grew forever. SQLite's own `LIMIT -1` is unreachable through Drizzle, which omits a negative limit and re-emits the bare offset; a sentinel past any real row count is what remains |
| `src/core/services/notifications/node/sqlite-store.db.test.ts` | Three `prune` cases against real SQLite: the age cutoff, the `maxRows` overflow, and a table under the cap | `prune` had no coverage here at all, which is how a SQL syntax error shipped. All three fail against the previous query with the same error the running app logged |

## 52. tmux's status bar does not belong in the agent pane (`ninebrains/tmux-status-bar`)

With tmux enabled, every agent pane gained a green bar across its bottom: tmux's stock status
line, naming a session the app already names in its own UI, and spending a row of the agent's
screen to do it. tmux here is how a session outlives the app, not something the user opened.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-commands.ts` | `buildTmuxShellLine` gains a `hideStatus` step (`tmux set-option -t <session> status off`), appended to the existing `configure` chain next to `mouse on` and `history-limit`; same `2>/dev/null \|\| true` guard as its neighbours, so an old tmux that rejects the option cannot fail the attach | The status line is tmux naming itself inside a pane opened to watch an agent. Configuring it belongs with the other session options the app already sets on the way in |
| `packages/core/src/services/pty/api/tmux.test.ts` | New unit case asserting the built shell line carries `mouse on`, `history-limit` and `status off` | The configure chain had no assertion that its steps survive; the existing case only covered targets and quoting |

No new Ninebrains-only files.

## 53. Verified multi-agent development build program (`ninebrains/plan-2wsgy`)

New Ninebrains-only files. Nothing inherited from Emdash is touched, so there is no upstream
rebase cost from this section; it is listed because the file's rule is that new
Ninebrains-only files are recorded here too.

| File | What | Why |
|---|---|---|
| `docs/strategy/README.md` | Index of the program: eleven workstreams, the agent roster, and the reading order | One entry point so a dispatched agent does not have to reconstruct the program from fragments |
| `docs/strategy/00-north-star.md` | Category, ICP, positioning, north-star metric, claims discipline, and the explicit "what we do not build" list | The decisions from the 2026-09-25 strategy document, condensed to what they bind us to. Everything else in the program cites this page rather than re-deriving it |
| `docs/strategy/01-swarm-charter.md` | Lane roster and Opus/Sonnet assignment, the three standing reviewers, the job envelope, retry and escalation, repo mechanics, path ownership, the H1 human dependencies, and the stop conditions | The swarm runs many lanes at once against one repository. File ownership is assigned rather than negotiated, and `packages/brain-core/src/types.ts`, `packages/gates-core/src/types.ts` and this file are serialised through L0 |
| `docs/strategy/02-execution-plan.md` | The dependency DAG, five waves mapped onto the strategy's 30/60/90, L0's scheduling rules, and three declared program risks | A wave opens when its inputs exist, not when a date arrives. The risks section exists because a program whose thesis is "declare what you did not establish" cannot ship a roadmap with undeclared ones |
| `docs/strategy/03-definition-of-done.md` | The universal bar, the claims gate, the four program risk tiers, and the four terminal states | The bar is the same one the product applies to user jobs, applied to the program that builds it |
| `docs/strategy/decisions.md` | L0's decision log: context, decision, alternatives, reversibility, owners | Append-only, newest first. Covers the split precedence rule, the program's own conflict-of-interest mitigations, and a correction of a commit message whose diff did not support it |
| `docs/strategy/workstreams/W1..W11*.md` | One page per workstream: intent, "where the code is today" with verified paths, deliverables, acceptance criteria, evidence required, declared limitations, follow-ups | A lane can be handed one page plus the definition of done and produce mergeable work. The "where the code is today" sections are deltas against the real `packages/gates-core/`, `packages/brain-core/` and `apps/emdash-desktop/` surfaces, not greenfield specs |
| `docs/strategy/briefs/*.md` | One copy-paste dispatch brief per lane, plus the R1/R2/R3 reviewer briefs | The exact text handed to a spawned agent. When a brief and a workstream page disagree, the workstream page wins |
| `docs/strategy/dag.md` | L0's dispatch-level job list: one row per job with hard edges, risk tier and state, plus the human-gated items scheduled as scarce capacity | Regenerated at each wave boundary and never mid-wave. The execution plan holds the shape of the DAG; this file holds the jobs |
| `docs/strategy/evidence/` | Per-job evidence records: the handoff report, the R1/R2/R3 verdicts, and the revision each was run against | Defines what "recorded in the deliverable's evidence record" means, which the definition of done referred to before anything implemented it |

## 54. A file dropped into a terminal arrived as a lone space (`ninebrains/terminal-drop-bracketed-paste`)

Dragging a file from Finder onto a terminal pane running Claude Code inserted one blank space
and no path. Dragging the same file from the in-app editor file tree worked. The two drop
branches built the same payload differently: the in-app branch sent plain text, the external
branch wrapped it in bracketed paste, the pane consumed the wrapped portion, and the only
byte left was the trailing space the caller appends. Reported as #84.

The trailing space is what makes the diagnosis certain: an empty path list returns before
`sendInput` in both `handleDrop` and `injectTerminalImagePaths`, so "no paths, space anyway"
cannot happen. A lone space proves the full wrapped payload was written.

| File | Change | Why |
|---|---|---|
| `src/core/features/terminals/api/browser/pty/terminal-image-paths.ts` | `buildTerminalImageInjection` returns `formatTerminalImagePaths` directly instead of wrapping it in `wrapAsBracketedPaste`; the reasoning is a `Ninebrains:` docblock on the function | Each path is already escaped into a single shell token, so there is nothing for paste protection to protect. This matches `core/primitives/prompt-injection/api/prompt-injection.ts`, which uses bracketed paste only for a multi-line payload going to a non-Claude provider — neither condition holds for a path. `wrapAsBracketedPaste` stays exported because `core/features/brain/node/attended.ts` still wraps the multi-line prompts it pastes into attended lanes, which is correct and unaffected |
| `src/core/features/terminals/contributions/browser/pty/pty-pane.tsx` | `injectTerminalImagePaths` gains an optional `platform`; the in-app file-tree branch now calls `injectImagePaths(paths, targetPlatform)` instead of formatting and sending the payload itself. `formatTerminalImagePaths` is no longer imported here | The bug existed because two branches did the same job in two places and drifted. One helper now serves both, so they cannot drift again. The optional `platform` preserves the in-app branch's `targetPlatform` override, which matters because a remote workspace is a Linux target even when the renderer is not |
| `src/renderer/tests/terminal-image-injection.test.ts` | Six cases under `path injection is never bracketed paste (#84)`: no markers on POSIX or Windows, the reported repro path with two consecutive spaces, multi-file separation, byte-for-byte equality with what the in-app branch produces across all three platforms, and the empty-list case | Verified to fail against the pre-fix function and pass after, so they fail for the reason they claim. The equality case is the regression guard for the unification, not for the wrapping |

No new Ninebrains-only files.

**What this does not establish.** The precise mechanism by which the pane consumed the wrapped
payload is still open, and #84 says so. `core/features/brain/node/attended.ts` writes
marker-wrapped payloads into attended Claude lanes unconditionally — including single-line
ones, asserted in `attended.test.ts` — and that is a working feature, so "Claude Code discards
marker-wrapped payloads" is not a sufficient explanation. The fix is justified by differential
evidence: the external branch now emits the same bytes as the in-app branch, which works.

## 55. A tmux server loss was invisible, total, and unexplained (`ninebrains/server-crash-l4w34`)

Three sessions chased "the tmux server keeps crashing" without finding a cause. The reason none
could is that nothing in the app ever recorded tmux: a full desktop log had zero tmux lines. The
following were each tested and eliminated, and `agents/risky-areas/pty.md` now carries the list so
they are not chased a fourth time.

- Segfault or abort. macOS writes a `.ips` crash report for CLI binaries (there are `node` ones);
  there has never been a tmux report on this machine.
- OOM or jetsam. tmux appears in none of the JetsamEvent files, including a 397-process snapshot.
- SIGKILL from `PosixPtyTerminator`'s process-group kill. The tmux server reparents to `ppid=1`
  with its own pgid within 50ms of `new-session`, so `kill(-rootPid)` cannot reach it, and it is
  never a descendant in the `ps` snapshot.
- "A stale socket means an unclean death." It does not: tmux leaves its socket behind after a
  clean `kill-server` too, so a socket with no server is not evidence either way.
- The test suite killing the live server. `tmux.test.ts` isolates through `TMUX_TMPDIR` and scopes
  its `kill-server` there.

What remains is that a tmux server exits when its last session ends, and `buildTmuxShellLine` is
fail-open: `has-session || new-session` cannot tell a dead server from a name that missed, so a
fresh server is created silently and the user is left looking at empty panes. That is
indistinguishable from a crash without a record of which server generation a session was spawned
into, which is what this patch adds.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-commands.ts` | `inspectTmuxSessions` returns server liveness *and* inventory from one call, with the server pid via `#{pid}`; `listTmuxSessions` becomes a wrapper over it. Every tmux invocation goes through `tmuxArgs`. `TMUX_HISTORY_LIMIT` becomes the exported `DEFAULT_TMUX_HISTORY_LIMIT` (100k → 10k) and a `buildTmuxShellLine` parameter, clamped by `resolveHistoryLimit`. New `findLegacyDefaultSocketSessions` | `listTmuxSessions` collapsed "the server is gone" into an empty array, which is exactly the knowledge a loss handler needs and the only place it is free. The limit lands in the shell line as a bare word under `|| true`, so an unparseable value would configure nothing and say nothing |
| `packages/core/src/services/pty/api/tmux.ts` | `resolveTmuxSession` also returns `serverState` and `serverPid`. `findTmuxSessionNamesByIdentity` now reads `inspectTmuxSessions(ctx).sessions` | Recording the generation at spawn is what later lets an exit be attributed: `exists: false` alone cannot tell a dead server from a name that missed. The second is a bug fix — see below |
| `packages/core/src/services/pty/api/local-spawn.ts` | The tmux spawn intent carries an optional `historyLimit`, passed to `buildTmuxShellLine` | Lets the host choose the per-pane scrollback cost |
| `packages/core/src/services/pty/api/index.ts` | Exports the socket helpers, the watch, the supervisor, `DEFAULT_TMUX_HISTORY_LIMIT` and `findLegacyDefaultSocketSessions` | Barrel for the new files |
| `packages/core/src/runtimes/terminals/node/runtime/runtime.ts` | Owns a `TmuxServerSupervisor`, records the generation at spawn, diagnoses on interactive exit (`reportTmuxExit`), reports legacy default-socket sessions once (`reportLegacyTmuxSessions`), and threads `spec.tmuxHistoryLimit` | The supervisor's `exec` is a *runner*, not a context: `withExecutionContext` disposes a context it had to build, so a context handed out would be dead by the time the probe used it |
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.ts` | The same supervisor wiring, keyed by tmux identity, plus `input.tmux.historyLimit` | These are the sessions tmux exists to protect — they outlive the app — so a server dying underneath them is the loudest thing this runtime can discover |
| `packages/core/src/runtimes/terminals/api/schemas.ts` | `tmuxHistoryLimit` on both interactive spec shapes | Host-settable scrollback |
| `packages/core/src/runtimes/tui-agents/api/schemas.ts` | `historyLimit` inside the `tmux` object | Kept with the identity it configures |
| `packages/core/src/services/pty/api/tmux.test.ts` | Assertions follow the socket and the `#{pid}` field; the legacy-reattach case matches on identity rather than exact shape because `serverPid` is live; new cases for socket scoping, the history limit and its clamping; an end-to-end case that runs the built shell line against a real tmux and asserts the limit landed and the default socket stayed empty | The socket case was verified to fail against a reintroduced bare `tmux`, so it is a real guard rather than a vacuous one |
| `packages/core/src/runtimes/terminals/node/runtime/runtime.test.ts`, `packages/core/src/runtimes/tui-agents/node/runtime/runtime.test.ts` | argv expectations go through `tmuxArgs` instead of re-pinning literals; list-format expectations gain `#{pid}` | Follows patch 49's instinct: match the verb and target, not one exact argv |
| `agents/risky-areas/pty.md` | A "What has been ruled out" section | So a fourth session starts from the supervisor's log lines instead of the eliminated hypotheses |

**A bug this surfaced.** `findTmuxSessionNamesByIdentity` called `listTmuxSessions` after that
import was dropped from `tmux.ts`, so it threw a `ReferenceError` that `killTmuxSessions`'
warn-only catch swallowed: tmux cleanup had silently stopped discovering renamed sessions and
fell back to deterministic names. It went unseen because the repo's `typecheck` target runs
`tsgo`, and a stray local `tsc` run crashes with a `Debug Failure` on this tree under Node 25,
which is easy to mistake for "typechecking is broken here".

New Ninebrains-only files: `packages/core/src/services/pty/api/tmux-socket.ts` (+ test),
`tmux-server-watch.ts` (+ test), `tmux-server-supervisor.ts` (+ test).

**What this does not establish.** The root cause is still unknown. Nothing here explains *why* the
last session ends; it makes the loss observable, attributable and no longer shared with the user's
own tmux server, and it lowers the per-pane memory a single server holds. The next investigation
should start from `tmux server changed underneath live sessions` in the desktop log. The socket
move also means sessions created by earlier builds are no longer managed by the app; they are
reported rather than killed, because destroying a user's live agents to tidy up a socket migration
would wreck exactly what the tmux design protects.

## 56. tmux scrollback is reachable from Settings (`ninebrains/tmux-scrollback-setting`)

Patch 55 lowered `history-limit` from 100k to 10k lines and made it a `buildTmuxShellLine`
parameter threaded through both runtime schemas, but nothing set it, so in practice every
pane got the default and the parameter was unreachable. This exposes it.

The value is an **app** setting rather than a host one. Host settings are edited through the
Machines surface, while the tmux toggle this sits beside lives in Settings → General and is
backed by the `project` app-settings contribution; putting the two controls in different
places to honour a per-machine distinction that a single-machine user never sees would have
been the worse trade.

| File | Change | Why |
|---|---|---|
| `src/core/primitives/app-settings/api/app-settings.ts`, `src/core/features/projects/contributions/settings.ts` | `tmuxHistoryLimit?: number` on `ProjectSettings`, schema `z.number().int().min(0).max(1_000_000).optional()`, and **no default** | Unset means "use the pty layer's default", which is where that number already lives. A default here would be a second source of truth that could drift from `DEFAULT_TMUX_HISTORY_LIMIT` |
| `src/core/primitives/project-settings/api/placement.ts` | `appDefaultTmuxHistoryLimit?: number` | Optional unlike its `appDefaultTmux` neighbour, so the ten existing `PlacementContext` fixtures stay valid and absence keeps meaning "leave the pty default alone" |
| `src/core/features/projects/node/create-project-provider.ts` | Supplies `appDefaultTmuxHistoryLimit: appDefaults.tmuxHistoryLimit ?? DEFAULT_TMUX_HISTORY_LIMIT` | The fallback is applied on a **feature node surface**, which is the only layer the core module-boundary rule lets import `services/pty` — the reason the default cannot live in the contribution or the UI |
| `src/main/bootstrap/boot/phases/services.ts` | `getProjectDefaults` reads the `project` settings once and returns both `tmuxByDefault` and `tmuxHistoryLimit` | One read instead of two for the pair |
| `src/core/features/tasks/api/node/task-session-launch-context.ts` | The context gains `tmuxHistoryLimit?: number`, reads `getPlacementContext()` alongside `resolveTmux()`, and omits the field when unset | Omitted rather than defaulted so this layer never has to restate the pty default |
| `src/core/features/terminals/node/wire-controller.ts` | Carries `tmuxHistoryLimit` from the launch context onto the terminal spec beside `tmuxEnabled` | The last hop to `buildTmuxShellLine` |
| `src/core/features/settings/browser/components/TaskSettingsRows.tsx` | New `TmuxScrollbackSettingRow`: a `Select` offering Default / 2,000 / 10,000 / 50,000 / 100,000 lines, disabled unless tmux is on and supported, with the standard reset affordance | Presets, not a free number field: the cost of a large value is live memory in one tmux server multiplied by every open pane, and a menu makes that trade visible where a text box invites a number nobody costed. "Default" clears the setting rather than writing a number, which is what keeps the browser surface free of the constant it cannot import |
| `src/core/features/settings/browser/pages/general-settings-page.tsx` | Renders the row under `EnableTmuxRow` | Beside the toggle it depends on |
| `src/core/features/settings/browser/search/settings-search.ts` | A `tmux-scrollback` entry with `history`, `history-limit`, `buffer`, `memory`, `multiplexer` keywords | Findable by the words someone would actually search after noticing tmux memory use |
| `src/core/features/tasks/node/task-session-launch-context.test.ts` | Two cases: a configured depth reaches the session, and an unset one is absent from the context | The first was verified to fail with the launch-context spread removed, so it fails for the reason it claims |

No new Ninebrains-only files.

**What this does not establish.** Nothing here bears on patch 55's open root cause. It also does
not migrate anyone: a profile with no stored value keeps getting the pty default, which is the
same 10k it already got.

## 57. The first tmux server loss was reported at session level only (`ninebrains/tmux-loss-evidence`)

Patch 55's supervisor met its first real occurrence and came back half-legible. Three agent
sessions were diagnosed `server-gone` within one millisecond of each other, and the
server-level report — the one that says the *server* went, not just a session — never fired.

The cause is in this repo's own code, not upstream's. `recordSpawn` stashed a generation and
nothing else, while `TmuxServerWatch` was fed only from inside `diagnose()`, which runs on pty
*exit*. So the first death reached a watch whose `running` was still false, and a watch that
never saw the server running cannot call its absence a loss: `server-lost` returned null and
the transition was dropped. The watch's own docblock claimed it could be driven from "a
spawn-time resolve"; nothing did.

The occurrence also could not be read. `server-gone` means "no server was reachable when this
pty exited", which is the same observation whether the server died under three live sessions or
those three sessions ended and the server exited after its last one, as tmux always does. The
pty's own exit code and signal are what separate those, and they were not recorded.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-server-watch.ts` | New `noteRunningServer(serverPid, sessionNames)`: records a live server seen outside a full inventory probe, keeps a known pid when handed null, and copies the session list | Seeding is what makes a first loss legible. It deliberately reports no change, because presence is not a transition; a generation replaced between two spawns is still caught per session, since each session's recorded generation is compared on its own exit |
| `packages/core/src/services/pty/api/tmux-server-supervisor.ts` | `recordSpawn` takes an optional `sessionName`, tracks it per key, and seeds the watch on every spawn; `forget` drops the name too | The server-level report exists to say what went down with the server, so it needs the names. Seeding on every spawn rather than the first keeps the list current as sessions come and go |
| `packages/core/src/runtimes/terminals/node/runtime/runtime.ts`, `.../tui-agents/node/runtime/runtime.ts` | Pass the resolved tmux session name at spawn; thread `PtyExitInfo` from `onExit` into the diagnosis and log `exitCode` and `signal` beside it | Without the signal a loss reads identically whether the agent finished or was killed, which is the ambiguity that made the first occurrence undiagnosable |
| `packages/core/src/services/pty/api/tmux-server-supervisor.test.ts` | Three cases: the first loss is announced, every seeded session is named, and a forgotten one is not | All three were verified to fail with the seeding line removed, so they fail for the reason they claim rather than passing by construction |
| `agents/risky-areas/pty.md` | A "The First Recorded Loss" section: the occurrence, what the surrounding evidence rules out, why `server-gone` is not the same claim as "the server crashed", and the three lines to read together next time | The eliminated-hypotheses list above it exists so the same ground is not re-covered; the first real datapoint belongs beside it |
| `packages/core/src/services/pty/api/tmux-server-watch.test.ts` | Four cases for `noteRunningServer`: a seeded sighting makes a later absence a loss, seeding reports nothing itself, a null pid preserves the known generation, and the seeded list is copied | The null-pid and copy cases mirror guarantees `observe` already had |

No new Ninebrains-only files.

**What this does not establish.** Still no root cause, and this patch deliberately does not claim
one. It also does not settle the occurrence that prompted it: that evidence is already written,
and `exitCode`/`signal` were not part of it. What the surrounding record does show is no tmux
crash report, no jetsam entry, 67% free memory, no kernel kill at that instant, the app alive
throughout — and two `caffeinate` power assertions dying 11ms *earlier* with `ClientDied`, which
is what an agent CLI exiting looks like. That points at the sessions ending first and tmux
exiting behind them, which would mean the "crash" was never one. The next occurrence is what
decides it.

## 58. The Brain loses its UI and gains a CLI (`ninebrains/hydra-integration`)

The Brain is now driven from the shell. `packages/brain-cli` adds `brain`, a
command-line client, and every Brain surface in the desktop window is removed. The
prompt for this was whether to adopt the harness from
[ndunl075/hydra](https://github.com/ndunl075/hydra); the answer was no — `brain-core`
already covers what hydra's `src/core` does and adds the token model, the gate floor
and the DAG hardening hydra has no equivalent for — so only the CLI half was built.

The CLI is a third role on the existing endpoint, not a second door. See
`docs/THREAT-MODEL.md` SEC-47 (M5) for the security argument and
`docs/plans/brain-headless-cli.md` for what a Brain that runs without the app needs.

### Patched Emdash files

| File | Change | Why |
|---|---|---|
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | `brain.stopAll` implementation and its `stop-action` import removed | The command no longer exists. STOP is the app menu, the tray and `brain stop` |
| `src/core/features/settings/browser/pages/general-settings-page.tsx` | "Brain" section and `BrainSettingsCard` removed; header description no longer mentions the Brain | `brain status`, `brain pause`, `brain resume` replace the card |

### Patched Ninebrains-only files

| File | Change | Why |
|---|---|---|
| `packages/brain-core/src/protocol/ops.ts` | `HOST_OPS` (10 ops), `USER_OPS`, `isHostOp`, `LANE_RUN_MODES`; each op added to `brainRequestSchema` | The contract has to name the controls the UI used to own before anything can authorize them |
| `packages/brain-core/src/protocol/execute.ts` | `BrainGrant.user?: true`; `ExecuteOptions.host`; `BrainHostOps`; `executeBrainRequestAsync`; parse and authorize factored into `prepare()` | Host ops are async and app-implemented. The sync executor still refuses them, so both executors share one authorization path |
| `packages/brain-core/src/protocol/scope.ts` | `grant.user` selects `USER_OPS`; `authorizeUserRequest` | One function holds the whole user-role policy, with each widening argued in its docblock |
| `packages/brain-core/src/protocol/http.ts` | Split into `handleBrainHttpRequest` (sync) and `handleBrainHttpRequestAsync` over a shared `check()` | Every SEC-04..SEC-06 transport check stays in one place, and `http.test.ts` needed no edit — the file that proves the endpoint is hard to attack was not touched for an unrelated reason |
| `packages/brain-core/src/protocol/node-http.ts` | Serves the async handler; forwards `options.host`; a rejection still closes the socket with a bare `INTERNAL` | SEC-07 must hold for the host half too, and a bug there must not hang a connection |
| `packages/brain-core/src/protocol/tokens.ts` | `issue()` refuses a `user` grant that is not brain `"user"`, or is a lane grant | The flag cannot be attached to the wrong identity |
| `packages/brain-core/src/protocol/results.ts` | `whoami.role` gains `user`; host ops map to `z.unknown()` | Their shapes belong to the app; pinning them here would drag desktop view types into brain-core |
| `packages/brain-core/src/types.ts` | `USER_BRAIN_ID` | `Identity` stays a two-member union: to the DAG the operator *is* a Brain, which is what the app's own `USER_IDENTITY` already assumed |
| `packages/brain-mcp/src/session.ts` | A `user` answer from `whoami` throws `SessionError` | A user token reaching an agent's shim is a misrouted token. Fail closed rather than pick a tool list |
| `packages/brain-mcp/src/tools.ts` | `DESCRIPTIONS` retyped to `Record<Exclude<BrainOp, 'whoami' \| BrainHostOp>, …>` | "Agents never see host ops" becomes a compile error instead of a convention |
| `src/core/features/brain/node/endpoint.ts` | `attachHost`, `publishCliHandshake`, `USER_LAUNCH_KEY`; `userDataDir` option; `mint` extracted; the handshake is removed before the endpoint closes | The endpoint starts before `BrainService` exists, so the host is late-bound. Removing the file first means a CLI racing shutdown hears "no Brain", not a 401 |
| `src/main/bootstrap/boot/ninebrains/create-ninebrains-services.ts` | Passes `userDataDir`; attaches the host, then publishes the handshake | In that order, so no token is readable for an endpoint that would answer `UNAVAILABLE` |
| `src/main/host/ninebrains/agent-stop-controls.ts` | `STOP_ALL_KEYBINDING` defined locally instead of read off `brainStopAllCommand` | The chord moves to the process that owns the only remaining in-app STOP, so it survives a hung window |
| `src/core/manifests/shared/command-catalog.ts`, `browser/scope-catalog.ts`, `shared/command-palette-catalog.ts` | `BRAIN_*` command and palette entries removed | The commands are gone |
| `src/core/features/lanes/browser/grid/lanes-view.tsx` | Drawer, titlebar controls, `LanesWithBrain` and `openProjects()` removed; the main panel is the grid | The drawer was the Brain's main surface |
| `src/core/features/lanes/browser/grid/lanes-grid.tsx` | "What does the Brain do?" button removed; the empty state points at the `brain` CLI | It opened a drawer that no longer exists |
| `src/core/features/lanes/browser/grid/lane-header.tsx` | `LaneRunModeControl` removed | `brain mode <lane> <attended\|unattended>` replaces it |
| `src/core/features/lanes/browser/grid/lane-cell.tsx` | The Brain-backed side-panel source is gone; the panel falls back to `emptyLaneSidePanelSource` | `brain jobs --lane <id>` replaces it |
| `src/core/features/arena/browser/arena-dashboard.tsx` | `BrainSection` and `projectNameOf` removed | `brain status` and `brain jobs` replace the cross-project panel |
| `src/core/features/planner/browser/planner-view.tsx` | `BrainStopButton` and the now-empty right slot removed | `brain stop` replaces it |
| `src/renderer/tests/browser/daily-use-screenshots.test.tsx` | Three Brain screenshot cases, their imports and `ARENA_JOBS` removed | Their components are gone |

### Deleted

`src/core/features/brain/browser/` entirely (`brain-drawer.tsx`, `titlebar-controls.tsx`,
`lane-run-mode.tsx`, `use-brain.ts`); `contributions/{arena,settings,palette,planner-controls,lanes-drawer,stop-action,commands}.ts`;
`api/browser/{client,side-panel-source}.ts`; `api/side-panel-items.ts` and its test;
`src/core/features/settings/browser/components/BrainSettingsCard.tsx`;
`src/core/features/lanes/browser/grid/brain-drawer-state.ts`.

`contributions/mementos.ts` **stays**: it is the versioned schema that persists Brain
sessions across restarts, not UI.

### New Ninebrains-only files

| File | What |
|---|---|
| `packages/brain-cli/` | The `brain` CLI: `args.ts` (parser), `commands.ts` (one request per verb), `connect.ts` (handshake discovery), `cli.ts` (`runCli`, exit codes 0/1/2/3), `bin.ts`, `README.md`, `test/cli.test.ts` |
| `packages/brain-core/src/protocol/handshake.ts` | The handshake: 0600 in a 0700 dir, loopback-only url schema, channel-aware discovery (`ninebrains`, `-canary`, `-dev`), pid liveness. `handshake.test.ts` |
| `packages/brain-core/src/protocol/user-role.test.ts` | The M5 proofs, including both widenings asserted by contrast with an agent token |
| `src/core/features/brain/node/cli-host.ts` | `BrainHostOps` over `BrainService`; the one place the app's `Result<T, BrainError>` meets brain-core's error codes |
| `docs/plans/brain-headless-cli.md` | What a Brain that runs without the desktop app would need |

### What this does not establish

The CLI needs the app running. `brain-cli/test/cli.test.ts` drives a real endpoint
with a real token and a real handshake, but the host half is a fake in that test —
process control, gates and session launching are still only exercised through the
desktop's own suites. Nothing here has been run against a packaged build.

## 59. ninebrains.dev is the canonical domain (`ninebrains/pane-undermine-bvpav`)

| File | Change | Why |
|---|---|---|
| `README.md` | Banner link, Website link, both installer one-liners, the `-RequireAttestation` PowerShell example and the published-docs line → `https://ninebrains.dev` and `ninebrains.dev/docs` (were `ninebrains.runs-on.dev` and `docs.advancelabs.dev/ninebrains`) | `ninebrains.dev` was registered to Advance Labs Inc. on 2026-09-25 so the product stops splitting its authority between a subdomain of a differently-named product and a parent-company docs umbrella (docs/strategy/decisions.md). The README is the most-copied source of the install command, so a stale host here outlives every other reference |

The rest of the migration touches Ninebrains-only files and needs no rows: the site and docs apps,
their Vercel configs, both installers, `llms.txt`, the release workflow and notes, `CHANGELOG.md`
and the strategy docs. `ninebrains.runs-on.dev` 301s to the new host from `apps/site/vercel.json`,
so upstream's README URL is the only inherited surface that had to change.

## 60. A workspace can open the Brain CLI in a terminal (`ninebrains/install-zuk6j`)

| File | Change | Why |
|---|---|---|
| `src/core/features/workspaces/contributions/browser/repository-header.tsx` | The repository header dropdown gains an "Open Brain CLI" item (above the destructive delete, with a separator): it calls the host `openIn({ app: 'terminal', path })` on the workspace root and toasts on failure | The bundled `brain` CLI (section 58) had no in-app entry point; opening a terminal in the workspace root is where it runs. Landed unlogged in `cf25b2766` (Arena/Lanes/Automations removal) and left unlogged when `82cc2b668` reformatted the file; the upstream divergence is recorded here |

## 61. The sidebar working spinner is self-correcting and provider-agnostic (`ninebrains/install-zuk6j`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/runtime/agent-state.ts` | `markOutputActivity` promotes idle/completed to `working` (source `output`) on raw pty output, but only for a provider without a `start` hook, and never over `awaiting-input`/`error` or an existing `working`; `resetIdleIfWorking` clears only a stale `working`. Tests in `agent-state.test.ts` | A provider with no `start` hook (e.g. codex) could never reach `working`, so its sidebar spinner never showed; and a `working` set by a hook had no idle path if the stop hook was missed |
| `packages/core/src/runtimes/tui-agents/node/runtime/runtime.ts` | `AGENT_STATUS_IDLE_MS` (15s) and a per-conversation output-silence timer: `onData` calls `markOutputActivity` and (re)arms the timer; on silence it fires `resetIdleIfWorking`. Timer cleared on stop, process exit, evict and dispose. Tests in `runtime.test.ts` | Interactive TUIs repaint ~1/s while working, so silence reliably means the turn ended. This clears a stuck spinner when a stop hook is dropped (a `claude --resume` session-id change misroutes it, #92) and provides the idle edge for providers with no stop hook. Fixes #118 |
| `packages/core/src/runtimes/tui-agents/api/schemas.ts` | `tuiAgentState.source` enum gains `output` | Distinguishes output-inferred `working` from `hook`/`input` sources |
| `src/core/primitives/agents/api/agent-events.ts` | `AgentEvent.source` union gains `output` | The desktop signal type must accept the new source the transition forwards from the TUI state |

## 62. A notification opens the conversation it belongs to (`ninebrains/install-zuk6j`)

| File | Change | Why |
|---|---|---|
| `src/core/features/conversations/api/browser/conversation-selectors.ts` | New `conversationTabKindForTask(taskId, conversationId)`: resolves `acp-chat` vs `conversation` from the conversation's type via the registry, falling back to `conversation` | The notification open handler knows a conversation only by id and had no way to pick the right tab kind |
| `src/core/features/workbench/contributions/browser/notification-open-handlers.ts` | The `task` open handler waits for the conversation to load and opens `conversationTabKindForTask(...)` instead of a hardcoded `'conversation'` | Panes key by `(kind, conversationId)`; opening `'conversation'` for an ACP chat missed the existing `'acp-chat'` tab and spawned a new/mismatched one, so clicking a notification opened a new conversation instead of the associated one (#118 sibling) |

## 63. The update check never strands the pill on "Checking…", and re-checks on wake (`ninebrains/install-zuk6j`)

| File | Change | Why |
|---|---|---|
| `src/main/host/updates/update-service.ts` | `performCheck` wraps the feed fetch + installer resolve in `runWithTimeout` (20s) and a try/catch that funnels any failure/timeout through a new `settleNoUpdate()` (status idle + a `not-available` event). Adds `onSystemResume()` (brings the next check forward by 10s after a wake) registered via `powerMonitor.on('resume', …)` in `initialize`, removed in `dispose`. `CHECK_TIMEOUT_MS` / `RESUME_CHECK_DELAY_MS` exported for tests | A check that threw or hung emitted `checking` but no terminal event, so the event-driven pill stuck on "Checking…" forever (common right after a wake, before the network is up). Now every check settles, the pill can dismiss, and a wake triggers a fresh check instead of waiting up to an hour. The trust chain is untouched: a failed check offers no update (fails closed). Tests in `update-service.test.ts` |

## 64. A Project stuck attaching stays escapable (`fix/project-attaching-retry-action`)

| File | Change | Why |
|---|---|---|
| `src/core/features/projects/browser/project-availability-presentation.ts` | `case 'attaching'` returns `recoveryActions(host, state.recovery, ['retry'])` instead of `actions: []`, and the `'attachment-unavailable'` descriptor's `correctiveActions` becomes `['retry']` | Both states rendered a spinner and zero actions, on the assumption that automatic recovery always completes. When an attach wedged (a transient 30s workspace-registry scan timeout is enough, #125) the banner offered no way back and the only fix was restarting the app. The `recover()` handler was already bound in `project-availability-boundary.tsx`; only the action list was empty. Applies to local and SSH, matching the Retry automatic SSH recovery already offers. Fixes #124 |
| `src/core/features/projects/browser/project-availability-presentation.test.ts` | Three expectations updated for the new Retry action; new `describe` covering local + SSH `attaching` and the `attachment-unavailable` issue | Regression guard: the actionless states are what stranded the user |
| `src/core/features/projects/browser/components/project-availability-banner.browser.test.tsx` | The `attaching` row of the progress-announcement table expects a `Retry now` button instead of `null` | The banner now renders the escape hatch in that state |

## 65. Release 0.2.3 (`chore/release-0.2.3`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.2 → 0.2.3 | Written by `pnpm run release:prepare 0.2.3`; `release.yml` refuses a version that does not match |

## 66. Each tmux pane carries its own per-pane environment (`fix/tmux-session-env-leak`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-commands.ts` | New `TMUX_FORWARDED_ENV` / exported `tmuxForwardedEnvKeys(env)` (keys matching `EMDASH_*`, `AI_AGENT`, `GIT_CONFIG_COUNT\|KEY_n\|VALUE_n`). `buildTmuxShellLine` gains a 5th parameter `forwardEnvKeys` and emits `-e KEY="$KEY"` per key on `new-session`, re-filtered through the same regex. When any key is forwarded the ensure chain becomes `has-session \|\| new-session -e … \|\| new-session` | `tmux new-session` does not copy the client's environment: a new session gets the *server's* global environment, frozen when the server first started, plus the `update-environment` whitelist (DISPLAY, SSH_*, TERM — nothing of ours). So pane #1 defined `EMDASH_PTY_ID` for every pane after it, every provider hook POSTed `X-Emdash-Pty-Id` for pane #1's conversation, and no other conversation ever left `idle` — no working spinner, no status dot (the #119 output fallback is deliberately off for a provider that has a `start` hook, i.e. claude). The git-credential handles leaked the same way, pointing one task's `git push` at another task's credential session. Names, not values: this line is the argv of a `/bin/sh` that outlives the pane and is world-readable on Linux, so the inner shell expands each `"$KEY"` from its own correct environment at exec time. `-e` is tmux 3.2+, and Debian 11 / Ubuntu 20.04 ship 3.0-3.1c where it is a usage error, hence the plain-spawn fallback: stale env there, exactly as before, rather than a pane that refuses to open |
| `packages/core/src/services/pty/api/local-spawn.ts` | Both tmux call sites in `resolvePosixSpawn` pass `tmuxForwardedEnvKeys(env)` | The resolved spawn env is the only place the correct per-pane values are known |
| `packages/core/src/services/pty/api/index.ts` | Re-exports `tmuxForwardedEnvKeys` | |
| `packages/core/src/services/pty/api/tmux.test.ts` | Four cases: forwarding by name (never by value), the tmux < 3.2 fallback, no `-e` clause and no fallback when nothing is forwarded, and the key-selection filter | Regression guard on both the identity bug and the argv-secret property |

## 67. Release 0.2.4 (`chore/release-0.2.4`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.3 → 0.2.4 | Written by `pnpm run release:prepare 0.2.4`; `release.yml` refuses a version that does not match. 0.2.3 was built to a draft but never published, so 0.2.4 is the first release to reach users since 0.2.2 and its changelog section carries 0.2.3's entries as well. The generated section also re-listed every commit back to `v0.2.2-canary.9` (#129) and was trimmed to the work that has not shipped |

## 68. Snapshot sync skips the path-owner scan for unchanged paths (`ninebrains/speed-euf5o`)

| File | Change | Why |
|---|---|---|
| `src/core/features/workspaces/api/node/registry/workspace-registry.ts` | `refresh` calls `findLiveByPath` only when the incoming path's identity key differs from the row's current path (or the row has none) | The host delivers its full registry snapshot every ~2 s, and `applyWorkspaceRegistrySnapshot` refreshes every live row in one synchronous transaction. `findLiveByPath` selects and parses every live row for the host, so each delivery was O(n²): with 159 live workspaces a profile of the main process put ~3 s of every 5 s in this chain, and keystrokes and scroll events queued behind it (choppy typing, laggy terminal scroll). An unchanged identity cannot create a collision, and the snapshot path already rejects identity conflicts up front in `assertNoIdentityConflicts`; moved paths are nulled first by `releaseMovedPaths`, so they still take the check |
| `src/core/features/workspaces/api/node/registry/workspace-registry.db.test.ts` | New case: an unchanged-path refresh never calls `findLiveByPath`, a changed one calls it once | Regression guard on the hot path |

## 69. Snapshot sync writes and pokes only what changed (`ninebrains/speed-rewrites`)

| File | Change | Why |
|---|---|---|
| `src/core/features/workspaces/node/sync/apply-workspace-registry-snapshot.ts` | Each matched record is compared with its already-loaded host row (`observationUnchanged`: every observation field except `observedAt`, JSON values compared as stored, path via `stableWorkspacePathDisplay`). Unchanged rows, and annotated rows already `missing`, skip `refresh` and only get `observedAt` bumped in one bulk `UPDATE`, and only when the stamp is over 30 s old. Matching reuses the loaded `hostRows` instead of a `getLive` per record. `appDbPokes.workspaces.poke` fires only when the transaction wrote something. Result counts keep their meaning (`refreshed` still counts every matched record) | The host re-delivers an identical full snapshot every ~2 s. On a 159-workspace profile two consecutive deliveries differed in zero observation columns, yet every row was rewritten and the renderer was poked to re-run every workspace query each time. The 30 s touch keeps the minute-granular "Synced … ago" label in `repository-header.tsx` honest |
| `src/core/features/workspaces/node/sync/apply-workspace-registry-snapshot.db.test.ts` | New case: a replayed identical snapshot leaves `updated_at`/`observed_at` untouched and does not poke; a stale stamp is touched (one poke) without bumping `updated_at`; a real change still refreshes | Regression guard |

## 70. A rescan that finds nothing new does not republish the record (`ninebrains/speed-host-publish`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/runtime.ts` | `saveRecord` still writes the record (with its fresh `lastObservedAt`) to the store, but calls `publish` only when the essence changed, the record was never published, or the published `lastObservedAt` is at least `UNCHANGED_REPUBLISH_INTERVAL_MS` (60 s) old | File-watch events rescan active worktrees every few seconds and nearly every rescan finds nothing new. Republishing just the bumped stamp sent every client a records delta, and the desktop applies each delta as a full snapshot transaction over every workspace: one delivery every ~2 s with 7 agent sessions. The store keeps the stamp because the scheduler's polling floor reads it. 60 s matches the minute-granular "Synced … ago" label |
| `packages/core/src/runtimes/workspace-registry/node/api/contract.test.ts` | New case: an unchanged rescan publishes nothing, a stale one publishes once, a real change publishes immediately | Regression guard |
| `packages/core/src/services/pty/api/tmux.test.ts` | "applies the history limit on the app socket" drops `TMUX` and `TMUX_PANE` from the inherited env | Run from inside a tmux pane (every Ninebrains agent session since tmux is on), `$TMUX` points the bare `tmux list-sessions` at that live server, so the "default socket is empty" assertion failed and blocked every agent's pre-push |

## 71. Archived tasks are deleted after a configurable retention window (`ninebrains/archived-cleanup`)

Replaces the behaviour of patch 43's archived-worktree expiry. That expiry removed only the worktree after a fixed 30 days and kept the task and its mirror row for Restore, so archived worktrees still piled up as live workspace rows (159 live, 117 of them archived, on one install). Every registry delivery re-applies those rows.

| File | Change | Why |
|---|---|---|
| `src/core/features/tasks/node/archived-worktree-cleanup.ts` (Ninebrains-only) | `sweepArchivedWorktrees` → `sweepArchivedTasks(deps, { retentionDays, dryRun })`. The same candidate selection and `isArchivedWorktreeSafeToRemove` guard (never observed, dirty, diff, detached HEAD, locked → skip; adopted never selected), but the action is now `deleteTask` for every task on the worktree, with worktree, branch and conversations. Unattached Projects are still skipped, so a task is never deleted while its worktree removal cannot reach the host. A dry run only counts | Deleting the task removes the row from the mirror; the user asked for task + worktree + branch |
| `src/core/primitives/tasks/api/tasks.ts` | `ARCHIVED_TASK_RETENTION_PRESETS` (1/7/14/30), `DEFAULT_ARCHIVED_TASK_RETENTION_DAYS` (7), `ArchivedTaskCleanupResult` | Shared by the node sweep and the settings UI |
| `src/core/primitives/app-settings/api/app-settings.ts`, `src/core/features/tasks/contributions/settings.ts`, `src/core/features/tasks/api/browser/hooks/useTaskSettings.ts` | New `tasks.archivedTaskRetentionDays` (default 7); `cleanUpArchivedWorktrees` stays the on/off switch | Stored settings are deltas merged over defaults, so existing installs pick up the default |
| `src/core/features/tasks/api/node/task-service.ts` | `cleanUpArchivedTasks(options)` runs the sweep with `deleteTask(…, { deleteWorktree, deleteBranch, deleteConversations: true })` | One entry point for the hourly sweep and the settings button |
| `src/core/features/tasks/api/wire-contract.ts`, `src/core/features/tasks/node/wire-controller.ts` | `cleanUpArchivedTasks` procedure `{ retentionDays, dryRun }` | "Clean up now" and its preview count |
| `src/main/bootstrap/boot/phases/services.ts` | The hourly sweep reads the setting and calls `taskService.cleanUpArchivedTasks` | |
| `src/core/features/settings/browser/components/TaskSettingsRows.tsx`, `src/core/features/settings/browser/pages/general-settings-page.tsx` | The row becomes "Delete archived tasks" (switch + retention select, and its description says unpushed commits go with the branch); new "Clean up archived tasks now" row with a dry-run count and a second click to confirm | |
| `src/core/features/tasks/node/archived-worktree-cleanup.db.test.ts` | Sweep cases rewritten for the new action: every task on a worktree deleted in order, a dry run deletes nothing, the five skip guards, and unattached Projects and delete failures counted | |

## 72. Release 0.2.5 (`chore/release-0.2.5`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.4 → 0.2.5 | Written by `pnpm run release:prepare 0.2.5 --from fa57a1feb`; `release.yml` refuses a version that does not match. `--from` because the `v0.2.4` tag is not on main's first-parent history (#129). The site-only #135 was dropped from the generated section |

## 73. Agent git credentials survive an app restart (`fix/git-credential-survives-restart`)

| File | Change | Why |
|---|---|---|
| `src/core/features/github/node/services/git-credential-server.ts` | `mintSession(target, { durable })`. Durable channels are saved with the server's port through an injected `persistence` and restored on start. `start()` listens immediately, trying the saved port first and falling back to any port. Revoking or evicting a durable channel re-saves | Agent sessions run in tmux and outlive the app, holding the port and nonce they were spawned with in an environment nothing can update. The server listened on a random port with an in-memory nonce map, so after any restart (an update, say) every surviving agent's `git push` hit a dead port with an unknown nonce and fell through to an interactive prompt (#150) |
| `src/core/features/github/api/node/services/git-credentials-service.ts` | `GitCredentialChannelServer.mintSession` takes `{ durable }`; `resolveSessionSpec` (PTY sessions) mints durable. Operation leases stay in memory | Leases are released in-process and must not outlive it |
| `src/main/bootstrap/boot/phases/services.ts` | Persistence is `encryptedAppSecretsStore` under `git-credential-channels` (safeStorage-encrypted); the server starts at boot | Saved nonces are credential-channel secrets, so they get the same storage as other app secrets |
| `src/core/features/github/node/services/git-credential-server.test.ts`, `src/core/features/github/api/node/services/git-credentials-service.test.ts` | New restart case: a durable channel answers on the same port from a second server sharing the persistence; operation and revoked channels get 403. The session-spec test now expects `{ durable: true }` | Regression guard for #150 |

## 74. Release 0.2.6 (`chore/release-0.2.6`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.5 → 0.2.6 | Written by `pnpm run release:prepare 0.2.6 --from 81c00ad5d` (the 0.2.5 release commit); `release.yml` refuses a version that does not match |

## 75. On-screen terminals render with WebGL (`perf/webgl-terminals`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json`, `pnpm-lock.yaml` | New dependency `@xterm/addon-webgl` `^0.19.0` (MIT, no dependencies, no install scripts; released alongside `@xterm/xterm` 6.0.0) | GPU rendering for terminals. After 0.2.5 the renderer was the largest CPU consumer (~25% with 7 streaming agents), and its JS work was xterm's DOM renderer building rows (#146) |
| `src/core/features/terminals/api/browser/pty/pty.ts` | `mount()` attaches a `WebglAddon`, `unmount()` and `dispose()` release it, and context loss falls back to the DOM renderer. A first failure turns WebGL off for the session. A `terminal.onResize` listener, registered after `open()`, and the attach path both call `renderPendingRowsNow()`, which flushes xterm's render debouncer synchronously through private fields and is a guarded no-op if they are renamed | Chromium caps live WebGL contexts per page (~16) and `FrontendPty` keeps every terminal alive, so only mounted terminals may hold one. Upstream stayed on the DOM renderer because a canvas renderer flickers on resize: setting `canvas.width` clears it synchronously, while xterm redraws on the next animation frame, so a ResizeObserver-driven resize paints one blank frame. Rendering in the same task closes that frame |
| `src/core/features/workbench/node/layout-contract.test.ts` | `pty.ts` allowlisted under "no onResize handlers", with its reason | The rule bans layout `onResize` callbacks that write to stores. This is xterm's terminal event, used only to repaint, which is the measurement-only case the rule says to allowlist after review |
| `src/renderer/tests/browser/terminal-webgl.test.ts` (new) | Canvas held only while mounted; 20 terminals cycled never leave a context behind; a resize draws in the same task (verified to fail with the synchronous render disabled) | Regression guards for the context budget and the flicker |

## 76. Release 0.2.7 (`chore/release-0.2.7`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.6 → 0.2.7 | Written by `pnpm run release:prepare 0.2.7 --from aefe9d812` (the 0.2.6 release commit); `release.yml` refuses a version that does not match |

## 77. Claude task sessions can skip plugins (`feat/agent-plugin-skip`)

Every agent session starts every enabled Claude Code plugin's MCP and language servers, so with
many agents per-session costs multiply (#158). Claude Code has no per-directory switch for user
plugins, but a per-launch `--settings` outranks user, project and local settings, and a plugin set
to `false` there starts none of its servers. Settings → Agents → Claude → Advanced settings gains
"Plugins to skip in task sessions" (one `name@marketplace` id per line). Task conversations launch
with `--settings '{"enabledPlugins":{<id>:false,…}}'`; the user's own terminal sessions keep every
plugin. If the user's own Additional parameters already pass `--settings`, the list is not applied
(two would silently override each other). Known limit: on Windows, cmd and PowerShell quoting may
mangle the JSON, as for Brain lanes' `--settings`. Ninebrains-only:
`src/core/features/conversations/api/plugin-skip.ts` (parse, and the argument builder, which drops
anything that is not a plugin id), `src/core/primitives/app-settings/api/plugin-id.ts` (the id
pattern and list cap, shared with the schema) and their tests.

| File | Change | Why |
|---|---|---|
| `src/core/primitives/app-settings/api/app-settings.ts` | `ProviderCustomConfig.skipPlugins?: string[]` | Where the list is stored, beside `extraArgs` and `env` |
| `src/core/services/settings/node/provider-config-schema.ts` | `skipPlugins`: plugin ids only (the shared pattern), at most 100 | Rejects bad values on import or sync, not just at launch |
| `src/core/features/conversations/node/tui-conversation-provider.ts` | Appends `pluginSkipArgs(providerId, skipPlugins)` to `extraArgs`, except for Brain lanes | Lanes already launch with their own guarded `--settings` (SEC-41), so they are left alone |
| `src/core/features/conversations/node/tui-conversation-provider.test.ts` | Claude gets the argument; lanes and other agents do not | Covers the launch path |
| `src/core/features/settings/browser/agents-page/InstalledAgentContent.tsx`, `AgentDetailSheet.tsx` | The Claude-only "Plugins to skip in task sessions" field; the sheet passes `agentId` | The user-facing setting |

## 78. Heavy check runs take turns (`perf/gate-slots`)

Part of #158. Each typecheck-and-test run costs about 1 GB of swap on a 16 GB Mac, and with many
agents pushing and many lanes verifying at once they ran side by side until the app hung. The
pre-push hook now takes a host-wide gate slot (`tooling/scripts/gate-slots.mjs`) before its checks,
and Brain tests-gate commands share a limit across jobs
(`src/core/features/gates/node/capabilities/command-slots.ts`, wired in
`create-ninebrains-services.ts`). Both allow one slot per 8 GB of RAM. These files are
Ninebrains-only.

| File | Change | Why |
|---|---|---|
| `CONTRIBUTING.md` | The pre-push section explains the gate slot, the wait message, reclaiming a dead owner's slot, the 30-minute cap and `NINEBRAINS_GATE_SLOTS` | So a contributor whose push pauses knows why and how to change the limit |

## 79. The release log tells a hang, a crash, a kill and a clean quit apart (`fix/main-hang-diagnostics`)

A release instance beachballed and was force-quit. Its log ended in a burst of FSEvents
"events were dropped" warnings and said nothing else: release builds log warn and above, no line
recorded that the main thread had stopped, memory is only sampled at debug level, and a clean quit
looked the same as a kill. `src/main/host/crash-diagnostics.ts` (Ninebrains-only) adds, all at warn
or error:

- a main-thread watchdog: a worker thread watches a heartbeat the main thread bumps every 500 ms
  and appends "main thread blocked" (with RSS) straight to the log file when it stops for 5 s,
  "still blocked" every 30 s, and "recovered" with the blocked duration. It writes from its own
  thread, so a hang that ends in a force quit leaves its own last line;
- `child-process-gone` and `render-process-gone` with reason and exit code (not on clean exits);
- window `unresponsive` and `responsive` with the blocked duration;
- "app memory high" with the five largest processes when the app's total working set reaches
  3 GB, at most every 10 minutes;
- "quit: clean exit", written synchronously on the shutdown coordinator's exit and on `will-quit`, so a
  log without it ended in a crash, a force quit or a kill.

| File | Change | Why |
|---|---|---|
| `src/main/bootstrap/boot/phases/prepare-electron.ts` | Calls `registerCrashDiagnostics(log, getLogFilePath())` after `registerProcessErrorLogging` | Wires the diagnostics in before any window or worker starts |
| `src/main/bootstrap/shutdown/index.ts` | The coordinator's `exit` writes "quit: clean exit" synchronously before `app.exit` | `app.exit` skips `will-quit` and ends the process before an async log write lands; without this a normal quit and a kill end the log the same way |
| `packages/core/src/services/fs-watch/impl/native-watch.ts` | A dropped-events error is reported only when it schedules a re-scan, not again while one is queued | Under heavy churn FSEvents reports drops in bursts; the hang's log had 128 identical warnings a minute. One per re-scan says the same thing |
| `packages/core/src/services/fs-watch/impl/native-watch.test.ts` | The coalescing test expects one warning, not two | Same |

## 80. A task opens the Brain TUI as a tab beside its conversations (`ninebrains/brain-pmxth`)

The `brain` TUI (section 58) had no in-app entry point that actually ran it: section 60's
"Open Brain CLI" opens an OS terminal at the workspace root and leaves the user to find the
bundled binary. A task can now open a terminal named "Brain", shown as a main-pane tab next to
the conversations (or in the drawer, from the drawer's menu), that types a line running the
bundled `brain-cli/bin.mjs` under the app's own Electron (`ELECTRON_RUN_AS_NODE=1`), with
`NINEBRAINS_PROJECT` set to the task's project and `NINEBRAINS_BRAIN_HANDSHAKE` set to this
app's handshake file, so a dev run never attaches to a running release Brain. The line is built
in main (`brain.cliCommand`, `brainCliCommandLine`) and POSIX-quoted with `formatCommandLine`.
Local tasks only: the CLI reaches the Brain over 127.0.0.1. Not on Windows yet.

| File | Change | Why |
|---|---|---|
| `src/core/features/terminals/browser/task-terminal/terminal-drawer-tab-bar.tsx` | The new-terminal shell dropdown gains a "Brain TUI" item below a separator; `NewTerminalButton` and the tab bar take `onOpenBrain` | The entry point, next to the shells it sits among |
| `src/core/features/tasks/browser/new-conversation-tab-button.tsx` | The tab strip's "+" gains a chevron dropdown: "New conversation" (same as the click) and "Brain TUI", which opens the Brain as a terminal tab in that pane; disabled in SSH tasks | The Brain lives where the conversations do, so it is entered from there |
| `src/core/features/terminals/contributions/browser/task-terminal/terminal-panel.tsx` | `handleOpenBrain` calls `taskView.openBrainTerminal(showTerminalInDrawer)` and toasts on failure | Wires the drawer's dropdown item; that one keeps the Brain in the drawer |
| `src/core/features/workbench/api/browser/task-composition.ts` | `isLocalWorkspace`, `openBrainTerminal(show?)` (default: a main-pane tab), `showTerminalInDrawer`; `createDefaultTerminal` takes an optional terminal name | Opens the named terminal, places it, and types the line from `brain.cliCommand` |
| `src/core/features/terminals/api/browser/task-terminal/terminal-manager.ts` | `createDefaultTerminal` takes an optional name; new `sendInput(terminalId, data)` | Types into a terminal from outside xterm; the PTY buffers input sent before the prompt is up |
| `src/core/features/tasks/contributions/commands.ts`, `src/core/features/tasks/browser/task-scope.tsx` | `task.openBrain` ("Open Brain TUI"), opening a main-pane tab; disabled in SSH tasks | Command-palette entry point |
| `src/renderer/tests/browser/terminal-shell-menu.test.tsx` | Passes `onOpenBrain`; asserts the item calls it | Covers the new item |

Ninebrains-only: `brain/api/contract.ts` (`cliCommand`), `brain/api/browser/client.ts` (new),
`brain/node/{brain-service,launch-config,wire-controller}.ts` and the `launch-config.test.ts`
case that runs the line through `/bin/sh`, `main/bootstrap/boot/ninebrains/brain-mcp-bin.ts`
(resolves either bundled bin) and `create-ninebrains-services.ts` (passes `brainCliBin`).

## 81. CI runners pinned to ubuntu-24.04 (`ci/pin-ubuntu-24.04`)

On 2026-10-19 `ubuntu-latest` began resolving to `ubuntu-26.04`, where Playwright refuses to
install `chromium-headless-shell`, so the browser tests and the `ci-ok` gate failed on every PR.
`ci.yml` (Ninebrains-only) pins its six jobs to `ubuntu-24.04`.

| File | Change | Why |
|---|---|---|
| `.github/workflows/code-consistency-check.yml` | `runs-on: ubuntu-latest` → `ubuntu-24.04` | Same runner as the rest of CI, so the gate does not depend on GitHub's `-latest` rollout |

## 82. Release 0.2.8 (`chore/release-0.2.8`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.7 → 0.2.8 | Written by `pnpm run release:prepare 0.2.8 --from 7d597140a` (the 0.2.7 release commit); `release.yml` refuses a version that does not match |

## 83. Windows updates install and relaunch (`fix/windows-update-install`)

On Windows the staged update never installed: every launch cleared the pending marker, quit, and
came back on the old version, then downloaded the same update again. The installer was spawned from
`will-quit`, but shutdown always ends in `app.exit()` (patch 79), which never emits `will-quit`.
Separately, the assisted NSIS installer ignores `runAfterFinish` under `/S` unless it gets
`--force-run`, so a working install would not have reopened the app.

| File | Change | Why |
|---|---|---|
| `src/main/host/updates/update-service.ts` | `will-quit` hook removed; `launchQueuedWindowsInstaller()` made public | The hook never fired, so the installer never ran |
| `src/main/bootstrap/shutdown/index.ts` | exit step calls `updateService.launchQueuedWindowsInstaller()` before `app.exit()` | Shutdown's one exit point is where the locked exe is about to be released |
| `src/main/host/updates/apply/index.ts` | installer args `/S --force-run /D=<dir>` | electron-builder's assisted template only starts the app after a silent install with `--force-run` |
| `src/main/host/updates/apply/index.test.ts`, `update-service.test.ts` | Tests for the installer args and for not relying on `will-quit` | Guards both regressions |
| `docs/RELEASING.md`, `agents/risky-areas/updater.md` | Windows apply step described as above | The docs described the broken `will-quit` path |

## 84. Release 0.2.9 (`chore/release-0.2.9`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.8 → 0.2.9 | Written by `pnpm run release:prepare 0.2.9`; `release.yml` refuses a version that does not match |

## 89. The task spinner stays on while subagents run (`ninebrains/status-k0f2c`)

Claude Code runs subagents in the background by default. The main turn ends, and `Stop` fires,
while they are still working, so the task showed as completed with no spinner. When a subagent
reported back the main agent resumed without a `UserPromptSubmit`, so nothing turned it back on.

| File | Change | Why |
|---|---|---|
| `packages/plugins/src/agents/impl/claude/hooks.ts` | `SubagentStart` / `SubagentStop` hooks installed and parsed by `agent_id` | The only signal that a subagent is still running |
| `packages/core/src/services/agent-plugins/api/plugins/capabilities/hooks-types.ts` | `CanonicalHookEvent` gains `{ kind: 'subagent', phase, agentId }` | Carries subagent start/stop through the hook pipeline |
| `packages/core/src/runtimes/tui-agents/node/runtime/agent-state.ts` | Per-conversation set of running subagent ids; `stop` is ignored while it is non-empty; a subagent start sets `working`; the idle safety net, `resetToIdle` and `clear` drop the set | Keeps the spinner on until the last subagent finishes; a dropped `SubagentStop` cannot pin it on |
| `packages/core/src/runtimes/tui-agents/node/runtime/agent-state.test.ts`, `packages/plugins/src/agents/impl/claude/hooks.test.ts` | Tests for the above | Guards the regression |

## 90. PDF viewer print no longer crashes macOS 27 (`fix/pdf-print-crash`)

Chromium's built-in PDF viewer opens the native print panel, which segfaults in AppKit (`PJCSessionHasApplicationSetPrinter`, null session) on macOS 27 (#168). The PDF iframe URL carries `#toolbar=0` so the Print button is gone, and the main window swallows Cmd/Ctrl+P in `before-input-event`.

Files: `apps/emdash-desktop/src/main/host/window.ts`, `apps/emdash-desktop/src/core/features/editor/browser/renderers/pdf-renderer.tsx`.

## 91. tmux server is never born in a task worktree (`fix/tmux-server-cwd`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-commands.ts` | `buildTmuxShellLine` runs `new-session` (both variants) from `cd /` and passes the pane's own directory explicitly with `-c "$OLDPWD"` | The tmux server keeps the cwd of the first client that starts it. Started from a task worktree, deleting that task left the server in a dead directory and every later pane died at startup, surfacing only as `can't find session` (#169) |
| `packages/core/src/services/pty/api/tmux.test.ts` | New e2e case on an isolated `TMUX_TMPDIR`: spawn from worktree A, delete A, spawn from B; the pane is still created in B | Fails on the old line, passes on the new one |

## 92. Retry a transient attach failure automatically (`fix/project-attach-auto-retry`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/projects/node/project-attachment-manager.ts` | `commitFailure` schedules a bounded retry (`retrySchedules.sequence([2s,5s,15s,30s,60s])`, `systemClock`) when the failure is `unexpected`; `startAttempt(..., isRetry)` bypasses the same-generation and non-eligible-failure guards for that retry; `cancelAttempt` clears the timer; manual `recover()` and a successful attach reset the count. `retrySchedule`/`clock` are injectable options | A 30s workspace-registry scan timeout surfaces as `unexpected`, which is not automatically eligible, and the local Host generation never changes, so the `attemptedHostGeneration` guard parked the Project until app restart (#125). Once the schedule is exhausted it waits for the manual Retry from #127 |
| `apps/emdash-desktop/src/core/features/projects/node/project-attachment-manager.test.ts` | New test: a first `open` timeout is retried automatically and attaches | Fails without the retry |

## 93. Component workers exit when orphaned (`fix/orphaned-component-workers`)

Workers survived app exit and were reparented to PID 1 (#126). Shutdown waited on `scope.dispose()`
with no bound, so one hung disposer meant `exit()` never ran, and a missed IPC `disconnect` was the
only parent-death signal.

| File | Change | Why |
|---|---|---|
| `packages/wire/src/worker/run-component-worker.ts` | `shutdown` races dispose against a 3 s timeout before `exit`; new 5 s parent poll (`process.ppid` change, injectable via `isParentAlive`) calls `shutdown` | A hung disposer or missed `disconnect` no longer strands the process; works after a main-process crash or SIGKILL |
| `packages/wire/src/worker/run-component-worker.test.ts` | New test: worker exits when the parent is reported dead | Guards the watchdog |

## 94. Index the cross-machine handoff and Pane UI plans (`ninebrains/cross-session-w2duw`)

Two fork-only plans were added under `agents/plans/`; the plans list in the inherited agent docs
index links them.

| File | Change | Why |
|---|---|---|
| `agents/README.md` | Two entries under `plans/`: `cross-machine-handoff.md` and `pane-ui-adoptions.md` | Agents find staged plans through this index |

## 95. System-mode theme slots and a theme contrast gate (`feat/theme-slots-contrast`)

System mode used to follow the OS between fixed Light and Dark. It now reads a per-appearance slot, so the dark side can be Hardstyle. A new test fails CI when any registered theme drops below WCAG AA for body text, or below 3:1 for status colours.

| File | Change | Why |
|---|---|---|
| `packages/theme/src/core/contrast.test.ts` | New WCAG contrast test over every theme in the manifest | Stops a ramp change from shipping unreadable text |
| `packages/theme/src/core/contract/semantic-template.ts`, `packages/theme/src/__generated__/semantic.css`, `packages/theme/src/__generated__/theme.css` | `foreground-success`, `-error`, `-info` move from step 9 to step 10 | Light and Solarized Light were under 3:1 on their tinted surfaces |
| `src/core/primitives/app-settings/api/app-settings.ts`, `src/core/features/workbench/contributions/settings.ts`, `src/core/manifests/shared/settings-contributions.ts` | New `systemThemeSlots` setting (`{ light, dark }`, default Light/Dark) | Stored in the existing settings store; no migration |
| `src/core/primitives/theme/browser/theme-provider.tsx`, `theme-classes.ts`, `index.ts`, `src/renderer/lib/providers/theme-provider.tsx` | System mode resolves through the slot; slots cached in localStorage | Applies the chosen theme |
| `src/renderer/index.html`, `src/core/primitives/theme/node/theme-classes.test.ts` | Pre-paint script reads the cached slots | The first paint matches the slot; the test pins the key |
| `src/core/features/settings/browser/components/ThemeCard.tsx` | Dark-slot select shown in System mode | The picker |

## 96. The completed status says it is unseen (`feat/status-grammar`)

`completed` already behaves as "done, unseen": the conversation store only shows it while
`agentStatusSeen` is false, and viewing the conversation clears it. The tooltip still read
"Agent completed", which does not say why the dot goes away.

| File | Change | Why |
|---|---|---|
| `packages/ui/src/react/components/agent-status/agent-status.tsx` | `completed` label → "Agent finished, not yet viewed" | Names the state the dot actually means |
| `packages/ui/src/react/components/agent-status/agent-status.stories.tsx` | Story label "Completed (done, unseen)" | The story covers every state |
| `apps/emdash-desktop/src/core/features/conversations/api/browser/conversation-seen-status.browser.test.ts` | New test of seen/clear and task-level ranking | Guards the behaviour that was untested |

## 97. README version references stay current (`ninebrains/aeo-seo-gf8jr`)

The README said v0.1.0 was out while v0.2.9 was shipping, which search and answer engines quoted
back as the project's state.

| File | Change | Why |
|---|---|---|
| `README.md` | Live release and stars badges; status line and download table no longer name a version | The README cannot fall behind a release again |

## 98. A new conversation's PTY takes the pane size on mount (`ninebrains/new-conversation-digpb`)

A conversation opened into a pane that had already calibrated kept its spawn size (seen: 153x88
beside 163x51 siblings). `calibrateCell` returns early when the cell metrics are unchanged, so the
mount resized only the xterm grid and never the backend; tmux then painted at absolute rows the
xterm did not have, and typed input overwrote the status line.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/terminals/browser/pty/use-pty.ts` | `measureAndResize` sends the pane's current cols/rows to this session's backend after calibrating | Every mount (new conversation, tab switch, rehydrate) leaves the PTY at the size xterm shows; also seeds `reconcileSize` |

## 99. Release 0.2.10 (`chore/release-0.2.10`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.9 → 0.2.10 | Written by `pnpm run release:prepare 0.2.10`; `release.yml` refuses a version that does not match |

## 100. Release builds run on macos-15 (`ci/release-macos-15`)

| File | Change | Why |
|---|---|---|
| `.github/workflows/release.yml`, `.github/workflows/build-matrix.yml` | mac runner `macos-14` → `macos-15` | GitHub retired the macos-14 image: the 0.2.10 run's mac job was cancelled with "The configuration 'macos-14-arm64-us-default' is not supported" |
| `docs/RELEASING.md` | runner table updated | Matches the workflow |

## 101. A failed conversation-list load no longer wipes a task's saved tabs (`ninebrains/tab-switch-tulms`)

After switching back to the window, a task could show the empty "New conversation" pane with every
tab gone, while the conversations still existed in the DB. `Resource.load()` swallows fetch errors,
so a task view rebuilt during a failed list load restored its layout against an empty list: each
conversation tab looked deleted and auto-closed on the next tick, and `startPersistence()` had
already run, so the empty layout overwrote the stored one.

| File | Change | Why |
|---|---|---|
| `src/core/features/workbench/api/browser/task-composition.ts` | `hydrateAndSeedPaneLayout` throws when the conversation list has no data; on a failed hydration `initializeReadyWorkspace` tears down, never starts persistence, and retries every 2 s (the retry is cancelled by `suspend()`) | The stored layout is only overwritten after a real restore |
| `src/core/features/conversations/browser/conversation-tab-provider.tsx` | A tab whose conversation is missing only because the list had not loaded reopens once it loads | A tab closed by a load race comes back instead of vanishing |
| `src/core/features/workbench/api/browser/task-composition-hydration.test.ts` (new) | No restore or persistence while the list is unloaded; retry restores once loaded; suspend cancels the retry | Regression guard; the first two cases fail without the fix |

## 102. Agents' OSC 8 links survive tmux (`ninebrains/in-terminal-links-3bcqi`)

Claude Code prints links as OSC 8 hyperlinks. tmux forwards OSC 8 only to a client whose terminal
declares the `hyperlinks` feature, and its stock `xterm*` features do not, so the link reached
xterm.js as bare text and clicking it did nothing. Plain-text URLs were never affected.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/tmux-commands.ts` | `buildTmuxShellLine` adds an `enableHyperlinks` step, `tmux set-option -s 'terminal-features[90]' 'xterm*:hyperlinks'`, to the `configure` chain under the same `2>/dev/null \|\| true` guard | The client is always our xterm.js (`TERM=xterm-256color`), which handles OSC 8 through `linkHandler`. A fixed array index keeps the option idempotent across attaches; tmux before 3.2 has no `terminal-features`, hence the guard. The feature is read at attach, so running clients pick it up on re-attach |
| `packages/core/src/services/pty/api/tmux.test.ts` | Asserts the shell line carries `xterm*:hyperlinks` | Guards the step |

## 103. Sidebar task drags land where the line says (`ninebrains/sidebar-drag-bounce`)

Dragging a task onto the near half of its neighbour sometimes bounced back. The sortable strategy
slid the rows to preview a swap as soon as the pointer entered the neighbouring row, while
`handleDragEnd` and the `InsertionIndicator` line decide above/below by which half of that row's
untransformed rect the pointer is in. Dropping in the near half previewed a swap but resolved to
the task's own slot, so nothing moved and the rows slid back.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/workbench/browser/sidebar/sidebar-virtual-list.tsx` | `SortableContext` strategy `verticalListSortingStrategy` → `keepRowsInPlace` (`() => null`) | Rows no longer shift mid-drag, so the insertion line is the only preview and the drop always matches it. Drop logic and project reordering are unchanged |

## 104. Release 0.2.11 (`ninebrains/release-0.2.11`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.10 → 0.2.11 | Written by `pnpm run release:prepare 0.2.11`; `release.yml` refuses a version that does not match |

## 105. Windows restart-to-update installs again (`ninebrains/update-p6cg1`)

Clicking **Restart now** on Windows closed the app and installed nothing. `queueWindowsInstall`
cleared the pending marker with `clearPendingUpdateSync`, which deleted the staged installer too, so
the exit step spawned a file that was gone. The spawn's ENOENT arrives asynchronously, after
`app.exit()`, so it was never logged.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/main/host/updates/staging.ts` | `clearPendingUpdateSync` → `clearPendingMarkerSync` (marker only); new `sweepStagedInstallers` removes staged installers when no update is pending | The installer must survive until it is launched at exit; the next boot cleans it up |
| `apps/emdash-desktop/src/main/host/updates/update-service.ts` | `queueWindowsInstall` clears only the marker; `sweepLeftoverUpdateDirs` sweeps staged installers on Windows unless this boot just queued one; `launchQueuedWindowsInstaller` checks the installer exists and logs the launch at warn | A boot that finds a pending update must not delete the installer it is about to run; a missing installer is now an error in the persisted log, which drops info lines |
| `apps/emdash-desktop/src/main/host/updates/staging.test.ts` | Marker-only clear keeps the installer; sweep removes leftovers, keeps them while an update is pending, and is a no-op with nothing staged | Regression guard; the first case fails without the fix |
| `agents/risky-areas/updater.md` | Windows apply step names `clearPendingMarkerSync` and `sweepStagedInstallers` | Docs match the code |

## 106. Release 0.2.12 (`chore/release-0.2.12`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.11 → 0.2.12 | Written by `pnpm run release:prepare 0.2.12`; `release.yml` refuses a version that does not match |

## 107. Shared host plan (`ninebrains/sync-gjlth`)

| File | Change | Why |
|---|---|---|
| `agents/README.md` | Docs map links `plans/shared-host/` | The plan for working on one host from several computers must be findable |
| `agents/architecture/state-ownership.md` | Describes shared hosts, where the host catalog owns projects, tasks, terminal names and conversation links | ADR 0009 changes who owns them |

## 108. Shared host contracts (`ninebrains/sync-gjlth`)

Contracts, fakes and wiring for using one host from several computers (`agents/plans/shared-host/`).
Nothing changes for users yet: every new field is optional and the new procedures return a typed
"unavailable" error until the host side lands. New files are `packages/core/src/runtimes/catalog/`,
`packages/core/src/primitives/session-control/` and `src/core/features/host-catalog/`.

| File | Change | Why |
|---|---|---|
| `packages/core/src/workspace-server/versions/{index,versions.test}.ts`, `packages/core/src/workspace-server/releases.test.ts`, `agents/architecture/workspace-server.md` | `PROTOCOL_VERSION` 9.0.0 → 9.1.0 | Additive minor. `versions/features.ts` (new) decides who may use it |
| `packages/core/src/workspace-server/index.ts`, `packages/core/src/workspace-server/wire/{contract,schemas,contract.test}.ts` | `catalog` mounted beside `portForwards`; health gains optional `connectedClients` | Server-only, so local desktop workers never carry the catalog |
| `packages/core/src/runtimes/terminals/api/{contract,schemas,index,schemas.test}.ts`, `packages/core/src/runtimes/tui-agents/api/{contract,schemas}.ts` | Optional `viewer` and `controller`; new `takeControl` and `uploadImage`; `session-key.ts` and tests (new); `viewer` left out of persisted TUI intents | Two desktops on one session must agree on who owns its size and keyboard |
| `packages/core/src/runtimes/{terminals,tui-agents}/node/api/controller.ts`, `packages/core/src/runtimes/tui-agents/node/runtime/runtime.ts` | Typed-error stubs for the two procedures; `viewer` dropped when an intent is stored | The host implementation is separate work |
| `packages/core/package.json`, `packages/core/tsdown.config.ts`, `pnpm-lock.yaml` | Exports and build entries for the catalog and session control | The server and desktop import them |
| `apps/workspace-server/src/gateway/{worker-manifest,worker-manifest.test,workspace-workers}.ts`, `apps/workspace-server/src/runtime/{paths,paths.test}.ts`, `apps/workspace-server/src/api/{controller,controller.test}.ts`, `apps/workspace-server/src/testing/controller.ts` | Catalog worker spawned, forwarded and given `catalog.db` in the state directory | Runs the host catalog |
| `src/core/services/hosts/api/node/host-runtime.ts`, `src/core/services/hosts/node/{host-service,hosts.test}.ts`, `src/main/gateway/host-availability.test.ts` | `HostRuntimeAccess.agreedMinor()` | The desktop must know per host what the server supports |
| `src/core/primitives/desktop-host/api/host-contract.ts`, `src/main/bootstrap/boot/wiring.ts` | `getViewerIdentity`, from `src/main/core/runtime/viewer-identity.ts` (new) | The renderer says who is viewing |
| `src/core/features/terminals/api/wire-contract.ts`, `src/core/features/terminals/node/{wire-controller,wire-controller.test}.ts` | `viewer`, `sessionKey`, `takeControl`, `uploadImage` and a `sessions` live model, all forwarded | The renderer could not see a terminal's controller or size |
| `src/core/features/conversations/api/{contract,node/types}.ts`, `src/core/features/conversations/node/{controller,createConversation,hydrateConversation,launch-tui-conversation,tui-conversation-provider,tui-conversation-provider.test,wire-controller,wire-controller.test}.ts`, `src/core/primitives/conversations/api/conversations.ts` | The same for agent terminals; `viewer` passed through to start and resume only when given | Starting a session gives the starter control |
| `src/main/core/preview-servers/{dev-server-bridge,dev-server-bridge.test}.ts` | The host comes from the bridge's own connection, not from the terminal key | On a shared host the key carries the other desktop's connection id, so the preview was never found. Same result for local and single-desktop hosts |

## 109. Workspace server on an always-on host (`shared-host/a`)

`install.sh` wrote `~/.emdash/workspace-server` while the desktop looked in
`~/.ninebrains/workspace-server`, so a managed install could never succeed, and nothing published
the server.

| File | Change | Why |
|---|---|---|
| `apps/workspace-server/install.sh` | Install root `~/.ninebrains/workspace-server` | Matches the desktop's `workspaceServerLayout()` |
| `apps/workspace-server/src/daemon/paths.ts` | Default socket under the same root; `managedLauncherPath` added | Same. `layout-agreement.test.ts` (new) fails if the three diverge |
| `apps/workspace-server/src/config.ts`, `apps/workspace-server/src/config.test.ts` | `service install`, `service uninstall` and `service status` commands | Entry point for the systemd service |
| `apps/workspace-server/src/index.ts` | Runs `service`; `start`, `stop` and `status` go through `systemctl --user` when the unit serves that socket | The desktop's lifecycle buttons must not start a second server beside the service |
| `apps/workspace-server/scripts/package.ts` | `--native` builds Linux native modules and verifies on the host | Builds a host artifact without Docker |
| `apps/workspace-server/scripts/package-helpers.ts` | Parses `--native`; `releaseTargets` is Linux only | `install.sh` refuses other systems, and macOS hosts are not planned |
| `apps/workspace-server/scripts/package.test.ts`, `apps/workspace-server/scripts/upload-r2.test.ts`, `apps/workspace-server/scripts/install.test.ts` | Expectations for the above | Keep tests in step |
| `.github/workflows/release-workspace-server.yml` | Restored as a manual workflow that publishes GitHub releases instead of R2 objects | The desktop already builds these URLs. Never marks a release Latest |
| `apps/workspace-server/docs/packaging.md`, `apps/workspace-server/docs/daemon.md`, `apps/workspace-server/docs/client-connection.md`, `apps/workspace-server/docs/docker-remote.md`, `agents/workflows/remote-development.md` | GitHub publishing, the service, and the new root | Docs match the code |
| `.gitignore` | Ignores `apps/workspace-server/dist-release/` | Staged release files |

## 110. SSH host keys and the Machines page (`shared-host/g`)

Nothing verified SSH host keys: `ssh2` accepts any key unless it is given a `hostVerifier`. Key paths
starting with `~` also failed when `HOME` is unset, which is usual on Windows.

| File | Change | Why |
|---|---|---|
| `src/core/services/ssh/node/lifecycle/ssh-connection-manager.ts` | Required `hostKeys` dependency; verifies before authentication and saves a new key before handing out the connection | The one place that dials, so every `ssh2` connection is covered |
| `src/core/services/ssh/node/transport/transports.ts` | ProxyJump runs with a generated config; spec parsing moved to new `proxy-jump-spec.ts`; a refused key in stderr becomes a `host-key` failure; end of stream waits for the exit reason | Each hop is verified, and a refused hop does not start the reconnect loop |
| `src/core/services/ssh/node/connect/{resolve-ssh-connect-config,production-connect-config}.ts` | `prepareJumpHosts` dependency | Supplies that config |
| `src/core/services/ssh/node/connect/ssh-connect-auth.ts` | Uses new `expandHomePath` | `~` works without `HOME` |
| `src/core/services/ssh/node/config/resolve-ssh-config.ts` | Reads `StrictHostKeyChecking`, `HostKeyAlias` and `UserKnownHostsFile` from `ssh -G` | Jump hosts keep the user's stricter setting and known hosts |
| `src/core/services/ssh/node/{ssh-service,controller}.ts`, `src/core/services/ssh/api/contract.ts`, `src/core/primitives/ssh/api/{index,ssh,ssh-service}.ts` | `getHostKeys`, `forgetHostKey`; connection tests report the key or the change | Show fingerprints; remove an old key deliberately |
| `src/main/bootstrap/core/ssh-service-factory.ts`, `src/main/bootstrap/boot/phases/infrastructure.ts` | Build the stores; pass `<userData>/ssh` | Wiring |
| `src/core/features/machines/browser/{machines-store.ts,machine-form.tsx}`, `src/core/features/machines/browser/components/machine-connection-card.tsx`, `src/core/features/machines/browser/pages/machine-details-page.tsx` | Fingerprints, removal, and the reason a connection failed | The reason was not shown anywhere |
| `src/core/services/ssh/node/connection-supervisor.acceptance.test.ts`, `src/core/services/ssh/node/lifecycle/ssh-connection-manager.test.ts`, `src/core/services/ssh/node/ssh-service.test.ts`, `src/core/services/ssh/node/connect/resolve-ssh-connect-config.test.ts`, `src/core/services/ssh/node/transport/transports.test.ts`, `src/main/bootstrap/core/ssh-service-factory.test.ts`, `src/main/gateway/{host-supervisor.ssh,workspace-server.remote}.test.ts`, `src/core/features/machines/browser/machines-store.test.ts`, `src/core/features/machines/browser/pages/machine-details-page.browser.test.tsx` | New dependency; host-key cases | Tests |
| `agents/risky-areas/ssh.md` | Host-key rules | Docs match the code |
| `src/core/services/hosts/api/contract.ts`, `src/core/services/hosts/api/node/host-service.ts`, `src/core/services/hosts/node/{host-service,wire-controller}.ts` | `getConnectedClients`: the server's `connectedClients` minus this desktop's own sockets | The Machines page must know whether someone else is connected |
| `src/core/features/machines/browser/components/workspace-server-card.tsx`, `src/core/features/machines/browser/pages/machine-details-page.tsx`, `src/core/primitives/urls/api/urls.ts` | Shows other connections; asks before Shutdown, Restart and Update; suggests tmux; explains WSL for Windows targets | One person's restart interrupts everyone |
| `src/core/services/hosts/node/hosts.test.ts`, `src/core/services/hosts/node/testing/connection-supervisor-fixture.ts`, `src/main/gateway/host-availability.test.ts` | Client-count cases and fakes | Tests |

## 111. Shared host catalog storage (`shared-host/b`)

The host catalog from section 108 now keeps its data in `catalog.db` instead of memory. New files
are in `packages/core/src/runtimes/catalog/node/` and `packages/core/drizzle-catalog.config.ts`.

| File | Change | Why |
|---|---|---|
| `packages/core/package.json` | `db:generate:catalog` script | Generates and bundles the catalog's migrations like the other stores |
| `apps/emdash-desktop/scripts/{db-generate,db-generate.test}.ts`, `agents/workflows/flows.md` | `catalog` added as the sixth schema | `pnpm run db:generate catalog` is the one supported way to add a migration |
| `apps/workspace-server/src/wire/{serve-socket,serve.test}.ts` | `serveSocket` counts open sockets and adds `connectedClients` to `health` | Shows whether another computer is connected. Stdio mode has no count, so the field stays absent there |
| `apps/workspace-server/docs/{daemon,client-connection}.md` | `catalog.db`, what to do when it is unreadable, and `connectedClients` | The server now refuses to start on a damaged catalog |

## 112. Shared host catalog on the desktop (`shared-host/c`)

The desktop mirrors each shared host's projects, tasks, terminals and conversation links. Local
projects and hosts without the catalog behave as before. The code is new, in
`src/core/features/host-catalog/`.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/services/app-db/node/schema.ts` | Tables `host_catalog_state`, `host_catalog_records`, `host_catalog_hidden_projects` and `host_catalog_project_merges` | Remember per host the last trusted `hostId`, which records came from it, what is hidden here, and which project ids were replaced |
| `apps/emdash-desktop/drizzle/meta/_journal.json` | Entry for generated migration `0047_strong_mongu` (new) | Creates those tables |
| `apps/emdash-desktop/src/main/db/tests/migration-identities.json` | Entry for migration `0047_strong_mongu`; the 47 earlier entries are unchanged | The test that keeps shipped migrations immutable needs each new one listed |
| `apps/emdash-desktop/tooling/fixtures/baseline.db`, `apps/emdash-desktop/tooling/fixtures/empty.db` | Regenerated by `db:fixtures`; `pre-0047.db` is new | Fixtures must match the schema |
| `apps/emdash-desktop/tooling/utils/db.ts` | Fixture path built with `fileURLToPath` | `URL.pathname` gave `C:\C:\…` on Windows, so every fixture test failed there |
| `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` | Builds `HostCatalogService`, exposes it as `ServicesBundle.hostCatalog`, attaches it to a host after the workspace mirror, and resolves merged project ids for the Git credential server | One composition point; a session started under an id that was merged must still get its credentials |

Open windows follow changes made on another computer. None of these paths stops a session or asks
the host to remove anything.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/primitives/conversations/api/conversations.ts` | New `removed` conversation event | `deleted` means deleted by this computer; `removed` only takes it out of the view |
| `apps/emdash-desktop/src/core/features/conversations/api/browser/conversation-manager.ts` | Handles `removed`, drops a conversation that moved to another task, and reloads after a gap in the events | A missed event left a stale list |
| `apps/emdash-desktop/src/core/features/conversations/node/sync/apply-conversation-snapshot.ts`, `apps/emdash-desktop/src/core/features/conversations/node/sync/conversation-sync-service.ts` | Report refreshed rows of remote hosts; new `announce-conversation-change.ts` tells open windows | A title changed elsewhere reached the database but no window. Older remote servers get this too |
| `apps/emdash-desktop/src/core/features/terminals/api/wire-contract.ts`, `apps/emdash-desktop/src/core/features/terminals/node/wire-controller.ts` | `events` stream that names the task whose terminals changed | Windows had no signal for it |
| `apps/emdash-desktop/src/core/features/terminals/api/browser/task-terminal/terminal-manager.ts` | Reloads its list on that event, and ignores a list read that overlaps its own create, rename or delete | Show the other computer's terminals without undoing a change in flight |
| `apps/emdash-desktop/src/core/features/projects/api/browser/stores/project-manager.ts` | A project removed elsewhere also closes its open view | It left a dead page |
| `apps/emdash-desktop/src/core/features/conversations/browser/conversation-manager.test.ts`, `apps/emdash-desktop/src/core/features/conversations/node/sync/conversation-sync-service.db.test.ts`, `apps/emdash-desktop/src/core/features/terminals/browser/task-terminal/terminal-manager.test.ts`, `apps/emdash-desktop/src/core/features/projects/browser/stores/project-manager.test.ts`, `apps/emdash-desktop/src/core/features/tasks/browser/stores/task-manager.test.ts` | Cases for the above | Tests |

A disconnected host that this computer never sent an import counts as `unsupported`, so it keeps the
old local behavior, and the first import uploads the result.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/workspaces/api/node/registry/workspace-registry.ts` | New `trackAgain` | Deleting our project untracks its repository for good; another computer's project for it would stay unusable here |
| `apps/emdash-desktop/vitest.config.ts` | `main-db` includes `src/main/bootstrap/**/*.db.test.ts` | `shared-host-operations.db.test.ts` was in no Vitest project, so it never ran |

The hourly archived-task cleanup must not delete for everyone.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/tasks/node/archived-worktree-cleanup.ts`, `apps/emdash-desktop/src/core/features/tasks/api/node/task-service.ts` | The cleanup skips projects on shared and unreachable hosts | One computer's retention setting deleted other computers' tasks unattended |
| `apps/emdash-desktop/src/core/features/settings/browser/components/TaskSettingsRows.tsx` | The setting and the "clean up now" count say so | The text promised to delete them |
| `apps/emdash-desktop/src/core/features/tasks/node/archived-worktree-cleanup.db.test.ts` | Cases for each kind of host | Tests |

## 113. Shared sessions in the app (`shared-host/e`)

Two computers can now open the same remote terminal or agent session. One controls its size and
keyboard; the other sees it scaled to fit and takes over by typing. The rules are in new
`session-control.ts`. Sessions without a `controller` field, which includes every local one, behave
as before.

| File | Change | Why |
|---|---|---|
| `src/core/features/terminals/api/browser/pty/pty.ts` | Optional `control` on the connector; `followPane`, `setFont`, `cellMetrics` and `refit`; gates OSC 52 | A viewer's grid follows the published size while mounted or parked. The font shrinks because xterm's mouse math breaks under a CSS transform |
| `src/core/features/terminals/api/browser/pty/pty-session.ts` | Passes the input's origin and `control` through | It wraps every connector |
| `src/core/features/terminals/api/browser/pty/xterm-log-sink.ts` | Optional `beginReplay` hook around retained output | Replayed queries must not be answered again |
| `src/core/features/terminals/browser/pty/use-pty.ts` | Tells typing from automatic replies; font and grid changes go through `FrontendPty` | Only a person's input may take control |
| `src/core/features/terminals/browser/pty/use-pty-pane-resize.ts` | Grid changes go through `followPane` | It also resizes hidden sessions |
| `src/core/features/terminals/contributions/browser/pty/pty-pane.tsx` | Viewer bar; pasted and dropped images upload to a shared host | A path on this computer means nothing on the host |
| `src/core/features/terminals/api/browser/task-terminal/terminal-manager.ts`, `src/core/features/terminals/api/browser/stores/terminal-registry.ts` | Watches live sessions on remote hosts; passes the viewer; programmatic input takes control | Source of `controller` and the published size |
| `src/core/features/conversations/api/browser/conversation-manager.ts` | Same for agent sessions; `reconcileSize` became `sessionChanged` and resends sizes itself only without session control | Its resend would fight the controller |
| `src/core/features/terminals/browser/task-terminal/terminal-manager.test.ts`, `src/core/features/conversations/browser/conversation-manager.test.ts` | Viewer, takeover and older-server cases | Tests |

Review fixes. Control is unknown again whenever the host is out of reach, and input waits while it is
unknown, up to 10 seconds and 100,000 characters. Then it is dropped with a message, never sent. New
files are `session-list-watch.ts`, `click-to-take-control.ts` and `shared-terminal-control.test.tsx`.

| File | Change | Why |
|---|---|---|
| `src/core/features/conversations/api/browser/conversation-manager.ts` | A live list that has not arrived is ignored, not read as empty; the latest list is applied to conversations added later; a failed subscription is retried | After a reconnect, keys went to a session another computer controlled; later terminals held keys for good |
| `src/core/features/terminals/api/browser/task-terminal/terminal-manager.ts` | Control is reset while the host is away; a failed subscription is retried | A former controller still thought it was in control; one failure turned control off for the task |
| `src/core/features/terminals/browser/pty/use-pty.ts` | A plain click in a viewed terminal takes control; a viewer's wheel is not sent as arrow keys | Typing or clicking takes over; arrow keys moved selections in the other computer's program |
| `src/core/services/hosts/api/contract.ts`, `src/core/services/hosts/node/wire-controller.ts`, `src/core/services/hosts/node/wire-controller.test.ts` | `getSessionControlSupport`, from the agreed protocol version; `unknown` without a connection | An older server must get its keys even if its session list fails. `getProjectRemovalMode` says `unsupported` for some hosts that are only not ready |
| `src/core/features/{terminals/api/browser/task-terminal/terminal-manager,terminals/api/browser/stores/terminal-registry,conversations/api/browser/conversation-manager}.ts` | Ask for that support; tell `SessionControl` about starts this app asks for | Keys typed right after a restart were refused until the list showed the new process |

## 114. Operations on a shared host (`shared-host/f`)

Every change to a shared task, conversation link, terminal or project is written to the host that
owns it first, and then to the local row. An unreachable host refuses the change. Local projects and
servers without a catalog keep the previous path. `projects/api/node/shared-catalog.ts` (new) makes
that decision. Paths are under `apps/emdash-desktop/`.

| File | Change | Why |
|---|---|---|
| `src/core/features/tasks/node/operations/{archiveTask,restoreTask,renameTask,setTaskPinned,updateLinkedIssue,updateTaskStatus,createTask,deleteTask,getDeletePreflight}.ts` | Take `catalogs`; write to the host first; undo the host record when a later step fails | Other computers must see the change, or nobody |
| `src/core/features/tasks/api/node/{task-service,task-session-manager}.ts`, `src/core/features/tasks/node/wire-controller.ts`, `src/core/features/tasks/api/wire-contract.ts` | Pass refusals to the UI; closing a task detaches on a shared host; a workspace stays active while another computer's task uses it; a late worktree is published by new `workspace-link-publisher.ts`, which keeps trying until the host has it; a host that does not answer counts as shared when a task is closed or stopped | One desktop must not stop the other's agents |
| `src/core/features/tasks/api/browser/stores/task-manager.ts`, `src/core/features/tasks/browser/{rename-task-modal,task-scope}.tsx` | Show why a shared host refused a change; a shared task is removed from the screen, and its view left, only after the host agreed; a notice says an archive is for everyone | The rollback was silent |
| `src/core/features/projects/contributions/project-stores.ts`, `src/core/features/projects/api/browser/stores/project-selectors.ts` | Register and find new `project-sharing-store.ts`; new `contributions/browser/shared-host-edits.ts` gives the disabled reason and the other-connections note | The screen must know who a change is for |
| `src/core/features/tasks/browser/{delete-task-modal,task-titlebar}.tsx`, `src/core/features/tasks/contributions/browser/task-context-menu.tsx`, `src/core/features/tasks/api/browser/delete-selected-tasks.ts`, `src/core/features/projects/browser/components/rename-project-modal.tsx`, `src/core/features/projects/browser/components/task-view/{task-list,task-row}.tsx`, `src/core/features/workbench/browser/sidebar/task-item.tsx` | Pin, rename, archive, restore and delete are disabled with a reason while a shared host is offline; the delete dialog says it applies to every computer | The host would refuse them |
| `src/core/features/terminals/api/browser/task-terminal/terminal-tab-view-store.ts`, `src/core/features/terminals/contributions/browser/task-terminal/terminal-panel.tsx`, `src/core/features/workbench/api/browser/task-composition.ts` | Closing a terminal on a shared host asks first (new `confirm-terminal-close.ts`); a failed close or rename is shown | It ends the shell on every computer |
| `src/core/features/conversations/node/{controller,createConversation,delete-host-conversation,deleteConversation,link-conversation-to-task,remove-conversation,wire-controller}.ts` | Write conversation links to the host | Same |
| `src/core/features/terminals/node/wire-controller.ts`, `src/core/features/terminals/api/wire-contract.ts` | Create, rename and delete through the host | Same |
| `src/core/features/automations/node/{run-adoption,wire-controller}.ts` | Adopted runs are recorded on the host under an id derived from the run | Two computers that open one run share one task |
| `src/core/features/projects/node/operations/{create-project,register-repository-workspace,renameProject,deleteProject,initialize-repository}.ts` | Adopt the host's project id; show a hidden project again; rename and delete through the host; refuse to move a shared project to another repository | One project per repository on the host |
| `src/core/features/projects/node/{controller,wire-controller,create-project-provider}.ts`, `src/core/features/projects/api/wire-contract.ts`, `src/core/features/projects/api/node/project-provider.ts` | `getProjectRemovalMode`; `delete` takes a scope; closing a shared project always detaches | "Remove from this computer" and "delete for everyone" are different actions |
| `src/core/features/projects/contributions/browser/use-confirm-delete-project.tsx`, `src/core/features/projects/api/browser/stores/project-manager.ts`, `src/core/features/projects/browser/stores/project-creation-types.ts`, `src/core/features/projects/browser/components/add-project-modal/add-project-modal.tsx` | The removal choice, error toasts, and following the host's project id after creation | UI for the above |
| `src/core/features/workspaces/api/node/operations/workspace-removal.ts` | On a shared host, worktrees another computer created count as owned; the deleted task can be left out of the in-use check | The computer that confirms the deletion removes the worktree |
| `src/main/core/runtime/operations/session-cleanup.ts` | Runtime clients are looked up per host; one that does not answer is an error, not the local workers | Remote sessions were looked for in the local workers |
| `src/main/bootstrap/boot/{wiring,phases/services}.ts`, `src/core/manifests/node/controllers.ts` | Build and pass `catalogs` and `hostCatalog` | Wiring |
| `src/core/primitives/{projects/api/projects,tasks/api/tasks}.ts` | `SharedHostWriteError` in the create and rename errors | Typed refusals |
| `src/core/features/tasks/node/operations/createTask.ts` | When the host gives no answer to a create, nothing is undone and the message says the task may exist; its planned worktree is kept so the task can be opened when the host sync delivers it | The task may be there and in use, so it must not be removed |
| `src/core/features/automations/node/{run-adoption,run-adoption.db}.test.ts`, `src/core/features/conversations/node/{createConversation,link-conversation-to-task.db,wire-controller}.test.ts`, `src/core/features/projects/browser/stores/project-manager.test.ts`, `src/core/features/projects/browser/components/rename-project-modal.browser.test.tsx`, `src/core/features/terminals/browser/task-terminal/terminal-tab-view-store.test.ts`, `src/main/core/runtime/operations/session-cleanup.test.ts`, `src/core/features/projects/node/operations/{create-project-from-remote,create-project,deleteProject.db,initialize-repository.db,renameProject.db}.test.ts`, `src/core/features/tasks/api/node/task-service.test.ts`, `src/core/features/tasks/browser/stores/task-manager.test.ts`, `src/core/features/tasks/node/operations/{archiveTask,createTask,deleteTask.db,getDeletePreflight.db,renameTask,restoreTask}.test.ts`, `src/core/features/tasks/node/task-session-manager.test.ts`, `src/core/features/terminals/node/wire-controller.test.ts` | New dependency; shared-host cases | Tests |

## 115. Shared sessions on the host (`shared-host/d`)

One terminal or agent, used from several computers (`agents/plans/shared-host/briefs/D-sessions-host.md`).
Session control, image uploads, the saved hook endpoint and shells that survive a restart are on only
when a worker gets the `shared` config, which the workspace server passes and the desktop does not.
New files are `packages/core/src/services/session-images/`,
`packages/core/src/runtimes/tui-agents/node/hooks/{hook-endpoint-store,hook-server.test}.ts` and
`packages/core/src/runtimes/terminals/node/runtime/shared-host.test.ts`.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/pty/api/{tmux,tmux-identity,index,tmux.test}.ts` | tmux identity is `terminal:<id>` or `conversation:<id>`; older identities and names are still found, by kind and id; kill takes every match | The old identities held the desktop's own host, project and task ids, so a second desktop started a second process |
| `packages/core/src/services/pty/api/tmux-commands.ts` | Sessions are listed with `tmux -u` | Without a UTF-8 locale, as in a service, tmux replaced the tabs with `_` and every session looked gone |
| `packages/core/src/services/pty/api/pty-session.ts` | `size`, the current size | Both runtimes republished the spawn size on every chunk of output |
| `packages/core/src/runtimes/terminals/node/{runtime/runtime,runtime/runtime.test,api/controller,component,worker-spec,worker-spec.test}.ts` | Keys from `terminalSessionKey`; start and kill serialized per terminal; output source kept for viewers across a restart; control, uploads and `restore()` | Two desktops must share one shell, see its output and agree on its size |
| `packages/core/src/runtimes/tui-agents/node/{runtime/runtime,runtime/runtime.test,runtime/types,api/controller,api/procedures,component,worker-spec,worker-spec.test}.ts` | The same for agents; an automatic respawn keeps size and control | A crash must not resize the agent under the person using it |
| `packages/core/src/runtimes/tui-agents/node/hooks/hook-server.ts` | Optional saved port and token, replaced together when the port is taken | Agents in tmux outlive the server and keep reporting to the address they were given |
| `packages/core/src/runtimes/acp/node/runtime/{conversation-handle,conversation-handle.test,session-manager.test}.ts` | Attaching keeps the host's model, mode, effort and collaboration mode | A second desktop's older values replaced them |
| `apps/workspace-server/src/gateway/workspace-workers.ts`, `apps/workspace-server/src/runtime/{paths,paths.test}.ts` | Terminals no longer end 5 minutes after the last viewer leaves; `shared` config and its state paths | Work continues on another computer |
| `agents/risky-areas/pty.md` | "Shared Sessions" section | The identity and cleanup rules are easy to break |

## 116. Shared host integration (`shared-host/i`)

Two desktops run against one real workspace server in
`apps/emdash-desktop/src/main/bootstrap/boot/shared-host-e2e/`. These are the fixes that came out of
it. New files are that folder, `apps/workspace-server/src/api/worktree-guard.ts` and
`apps/workspace-server/src/daemon/failure-reason.ts` with its test.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/api/{errors,index}.ts`, `packages/core/src/runtimes/workspace-registry/api/schemas/operations.ts` | Optional `exceptTaskId` when deleting a worktree; `WORKTREE_IN_USE_STAGE` and `isWorktreeInUse` | The host must know which task is giving the worktree up, and desktops must recognise its refusal |
| `apps/workspace-server/src/api/{controller,controller.test}.ts` | Deleting a worktree first reads the host's catalog. It is refused while another task uses the worktree, or when the catalog cannot be read | A desktop that was offline deleted a worktree another desktop was working in |
| `apps/emdash-desktop/src/core/features/workspaces/node/sweep/{workspace-deletion-sweep,workspace-deletion-sweep.db.test}.ts`, `apps/emdash-desktop/src/core/features/workspaces/api/node/{registry/workspace-registry,operations/workspace-removal}.ts` | An in-use refusal clears the pending deletion instead of retrying it | The worktree belongs to somebody else's task now |
| `apps/emdash-desktop/src/core/features/tasks/api/node/{task-session-cleanup,task-service}.ts`, `apps/emdash-desktop/src/core/features/{tasks/node/operations/deleteTask,projects/node/operations/deleteProject}.ts` | Sessions are found before the host is asked and stopped only after it agrees | A refused or unreachable deletion had already stopped running work |
| `apps/emdash-desktop/{package.json,tsconfig.node.json}` | The scenarios are type-checked by their own `tsconfig.shared-host-e2e.json` | They use browser types, which the Node program must not see |
| `apps/workspace-server/src/daemon/{start,start.test}.ts` | A failed start names the cause and the log file | A damaged catalog only said the server did not become healthy |
| `packages/wire/src/live/replica/{log,state,job}.ts` | A replica subscribes before it takes its first snapshot, through the new `start.ts`, and gives up after 30 seconds. `attach-gap.test.ts` is new | Output, a change or a job's result between the two was lost until the next one, so an opened terminal could stay blank |

## 117. Review fixes for the always-on host (`shared-host/a`)

| File | Change | Why |
|---|---|---|
| `.github/workflows/ci.yml` | Required `shared-host` job: builds the server, installs tmux and runs the two-desktop scenarios with `EMDASH_TEST_REQUIRE_SHARED_HOST=1` | They skipped in CI, because nothing there built the server |
| `apps/emdash-desktop/package.json` | The Nx `test` target builds the workspace server first, and its inputs include that build and every `EMDASH_TEST_*` switch | A cached pass could hide a skip |
| `apps/workspace-server/package.json` | The Nx `build` inputs include the workspace packages | The server bundles them, so a change in `packages/core` restored a stale build from the cache |
| `.github/workflows/release-workspace-server.yml` | Build, stage, publish and verify are separate jobs. Only publish can write, and only its `gh` steps get the token | Dependency code ran with a token that could write |
| `apps/workspace-server/install.sh` | Comment only | It said that nothing is published, and ships in every release |
| `apps/emdash-desktop/src/core/services/ssh/node/transport/transports.ts` | Passes on which jump hosts could not be checked | The refusal says why, and what to do |
| `agents/risky-areas/ssh.md`, `agents/workflows/remote-development.md` | Jump-host rule; path of the host-key code | Docs match the code |
| `apps/workspace-server/docs/daemon.md`, `apps/workspace-server/docs/packaging.md` | Remaining state files, the hook token, the worker list and the release jobs | Same |

## 118. Release 0.3.0 (`chore/release-0.3.0`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.2.12 → 0.3.0 | Written by `pnpm run release:prepare 0.3.0`; `release.yml` refuses a version that does not match |

## 119. Terminal links follow paths with escaped spaces (`ninebrains/command-click-knp61`)

Command-clicking a dropped macOS screenshot path did nothing. Its spaces are shell-escaped (`\ `), the
matcher stopped at the first backslash, and agent TUIs break such a path across lines at those spaces.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/terminals/browser/pty/file-link-detection.ts` | Paths may contain backslash-escaped characters, and the link text is unescaped. A line ending in an escaped space always joins the next; other hard breaks still join at most once each way | Links the whole path from any of its lines, for both Command-click and the context menu |
| `apps/emdash-desktop/src/renderer/tests/file-link-provider.test.ts` | Escaped, hard-wrapped and line-continuation cases | Guards the above |

## 120. Release 0.3.1 (`chore/release-0.3.1`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.3.0 → 0.3.1 | Written by `pnpm run release:prepare 0.3.1`; `release.yml` refuses a version that does not match |

## 121. Claude's idle reminder no longer clears the spinner while subagents run (`ninebrains/status-mr3qn`)

Claude sends its idle `Notification` ("Claude is waiting for your input") about 60 seconds after the
main turn's `Stop`, even while background subagents are still working. Section 89 kept `Stop` from
ending `working`, but the notification still turned the task to `awaiting-input`. Once the user had
seen the task, the sidebar showed only its timestamp, as if nothing was running.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/runtime/agent-state.ts` | An `idle_prompt` notification is ignored while the conversation has running subagents; permission prompts still apply | Keeps the spinner on until the last subagent finishes, and still shows when a subagent needs approval |
| `packages/core/src/runtimes/tui-agents/node/runtime/agent-state.test.ts` | Test for both cases | Guards the regression |

## 122. A Task whose worktree was deleted offers to restore it (`ninebrains/random-close-x9ll8`)

Another agent's cleanup removed a running Task's worktree. The registry marked it `missing`, but the
Task view only shows that state for unprovisioned Tasks, so the open Task stayed "ready" and every new
session failed with `spawn ENOENT` in the dead directory.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/features/tasks/browser/main-panel.tsx` | The missing-workspace state, with Re-provision, also covers provisioned Tasks, with copy that says the worktree was deleted | Explains the failure and gives a one-click restore |
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.ts` | `git worktree prune` before the inspect stage lists worktrees | A worktree removed with `rm -rf` left an admin entry that read as existing and claimed its branch, so the re-provision failed |
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.test.ts` | Recreates a worktree deleted from disk on its surviving branch | Guards the above |

## 123. A cloud server as the shared host (`docs/cloud-host`)

Workspace server 0.1.5 is now published, so any Ubuntu server can install it. This adds a guide
with a cloud-init file, inline so it can be copied from the site, that sets one up in one paste.
Tested on the Ubuntu 24.04 cloud image with a NoCloud seed: server healthy after a reboot, `dev` without sudo, socket reachable over SSH. The
Tailscale branch was not run.

New Ninebrains-only file: `docs/guide/cloud-host.md`.
Also changed: `docs/guide/README.md` and `docs/guide/several-computers.md` link to the guide.

## 124. Hide the Brain, the context bar and a quiet Activity badge (`feat/hide-unused-ui`)

The user does not use the Brain (the flow is too unintuitive), the "Add context" bar under the
terminal, or the Activity badge. All three are hidden, not deleted.

| File | Change | Why |
|---|---|---|
| `src/core/primitives/app-identity/api/fork-flags.ts` | `BRAIN_UI_ENABLED = false` | One switch for every way into the Brain, Planner and Lanes |
| `src/core/features/workbench/browser/home-view.tsx` | "Open Planner" tile only with the flag | As above |
| `src/core/features/tasks/browser/new-conversation-tab-button.tsx`, `src/core/features/terminals/browser/task-terminal/terminal-drawer-tab-bar.tsx` | "Brain TUI" menu items only with the flag | As above |
| `src/core/features/workbench/browser/window-scope.tsx`, `src/core/features/tasks/browser/task-scope.tsx` | `lanes.open`, `planner.open`, `task.openBrain` are `hidden` without the flag | Keeps them out of the command palette |
| `src/core/features/workbench/contributions/settings.ts` | `hideContextBar` defaults to `true` | Upstream already had the setting; Settings → Interface turns the bar back on |
| `src/core/features/tasks/browser/components/activity-badge.tsx` | `ActivityBadge` renders only when a step failed | A failed setup or run script is still the one thing worth a titlebar badge |
| `src/core/features/workbench/browser/home-view.browser.test.tsx`, `src/renderer/tests/browser/terminal-shell-menu.test.tsx` | Mock the flag on | Keep the hidden entry points tested |

## 125. Release 0.3.2 (`chore/release-0.3.2`)

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/package.json` | `version` 0.3.1 → 0.3.2 | Written by `pnpm run release:prepare 0.3.2`; `release.yml` refuses a version that does not match |

## 126. Agents that survive a desktop restart keep reporting status (`fix/status-after-restart`)

A TUI agent gets its hook port and token (`EMDASH_HOOK_PORT` / `EMDASH_HOOK_NONCE`) when it starts.
The desktop picked a new random port and token on every launch, so an agent that outlived the app in
tmux sent every status hook to a dead port and the sidebar showed no status. Section 116's
`HookEndpointStore` already reopens a saved endpoint, but it was wired only under `shared`, which
only the workspace server passes.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/tui-agents/node/component.ts` | `hookEndpointFilePath` is a top-level config field instead of `shared.hookEndpointPath` | Lets a single desktop keep its hook endpoint too |
| `packages/core/src/runtimes/tui-agents/node/worker-spec.ts` | Passes `hookEndpointFilePath` through | Same |
| `packages/core/src/runtimes/tui-agents/node/worker-spec.test.ts` | Test for the field without a shared host | Guards the above |
| `apps/emdash-desktop/src/main/core/runtime/session-intent-stores.ts` | `tuiAgentsHookEndpoint` path in `userData` | Where the desktop keeps the endpoint |
| `apps/emdash-desktop/src/main/gateway/desktop-workers.ts` | Passes that path to the TUI worker | Turns the persistence on for the desktop |
| `apps/workspace-server/src/gateway/workspace-workers.ts` | Passes its existing endpoint file as `hookEndpointFilePath` | Follows the field's move; behaviour unchanged |

## 127. The e2e suites switch the Brain UI back on (`fix/e2e-brain-ui`)

Patch 124 hid the Brain, Planner and Lanes entry points, and the release e2e job (which PR CI skips)
failed: three suites open Lanes from the command palette.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/core/primitives/app-identity/api/fork-flags.ts` | `BRAIN_UI_ENABLED` is on when localStorage `ninebrains.brainUi` is `on` | A switch the harness can set at runtime; also lets a user bring the Brain back |
| `apps/emdash-desktop/e2e/harness.mjs` | `launchApp` sets that key and reloads | Every suite launches through it |

## 128. Software factory C0-A: flags, job types, fleet, budgets, stub slices (`sf/c0-a`)

Stage A contracts. Everything ships dark behind `MISSION_CONTROL_ENABLED` and `FACTORY_ENABLED`
(both off). Only files inherited from Emdash are listed.

| File | Change | Why |
|---|---|---|
| `packages/core/package.json`, `packages/core/tsdown.config.ts`, `pnpm-lock.yaml` | `@ninebrains/brain-core` dependency; `./runtimes/factory/api` entry | `fleet.ts` reads job and landing states |
| `packages/core/src/primitives/sqlite-store/node/brain-core-store.test.ts` | Moved here from brain-core | brain-core's `@emdash/core` devDependency would make the workspace graph circular |
| `packages/core/src/runtimes/factory/api/` *(new)* | `deriveFleetGroup`, `fleetRowSchema`, escalation enums | Contracts §3.3 |
| `src/core/primitives/app-identity/api/fork-flags.ts` | `MISSION_CONTROL_ENABLED`, `FACTORY_ENABLED` | Contracts §7; the Brain UI keeps `BRAIN_UI_ENABLED` |
| `src/core/features/settings/contributions/{views,settings-pages}.ts`, `src/core/features/settings/browser/{components/SettingsPage.tsx,search/settings-search.ts}`, `src/core/features/settings/browser/factory` | `factory` settings tab, registered only with `FACTORY_ENABLED` | Placeholder so V-04 needs no manifest edit |
| `src/core/manifests/browser/{browser-contributions,view-catalog,scope-catalog,settings-page-contributions,settings-page-contributions.test}.ts`, `src/core/manifests/shared/{command-catalog,domain-contracts}.ts`, `src/core/manifests/node/controllers.ts` | Register the empty `intake`, `landing`, `mission-control`, `escalations` slices and the `landing` wire domain | Later lanes only edit their own slice |

## 129. Software factory V-01: Mission Control view (`sf/v-01`)

Stage A view, dark behind `MISSION_CONTROL_ENABLED`. The view itself lives in the fork's
`features/mission-control/` slice. Only files inherited from Emdash are listed.

| File (under `apps/emdash-desktop/`) | Change | Why |
|---|---|---|
| `src/core/features/workbench/browser/sidebar/left-sidebar.tsx` | Mission Control item with the Needs-you badge, behind the flag | R5-16 |
| `src/core/primitives/telemetry/api/telemetry.ts` | `mission-control` in `FocusView` | Navigation telemetry types the view id |
| `src/core/features/workbench/browser/window-scope.tsx` | Binds `app.toggleMissionControl` (`Mod+Shift+M`) | R4-30 |
| `src/renderer/main.tsx` | Lands on Mission Control on the first launch with the flag on | R4-30 |
| `src/core/primitives/conversations/api/conversations.ts`, `src/main/core/agent-status/agent-status-service.ts`, `src/core/features/conversations/api/browser/conversation-manager.ts` | `agent-status-changed` carries `notificationType`; the renderer keeps it | An `idle_prompt` is "your turn", not a blocker (R4-12). Not persisted: after a restart the type is unknown and counts as a blocker |

## 130. Software factory E-05: local needs-you signals (`sf/e-05`)

Stall watchdog, pending ACP permissions and Mission Control's needs-you notification. Dark behind
`MISSION_CONTROL_ENABLED`; with it off no timer runs and notifications behave as before. Only files
inherited from Emdash are listed.

| File | Change | Why |
|---|---|---|
| `src/main/core/acp/agent-status-bridge.ts`, `src/main/core/agent-status/tui-agent-status-bridge.ts` | `localSessions()` accessor | The watchdog reads last output, pid and pending permission counts |
| `src/main/core/acp/agent-status-transition.{ts,test.ts}` | `start` when the last pending permission is answered mid-turn (not flag-gated) | The conversation stayed `awaiting-input` until the turn ended |
| `src/main/bootstrap/boot/ninebrains/create-local-signals.ts` *(new)* | Wires the service to the DB, bridges, window focus and `powerMonitor` | Main-process adapter |
| `src/main/bootstrap/boot/{phases/services,wiring}.ts` | Creates the service with Mission Control on | Boot wiring |
| `src/core/manifests/{shared/domain-contracts,node/controllers}.ts` | `escalations` wire domain | Live model of local signals, focused-task report |
| `src/core/services/notifications/api/{routing,routing.test}.ts` | `mission-control.needs-you` shows while the app is focused | Its producer suppresses only the task on screen |
| `src/core/services/notifications/node/producers/agent-status-producer.ts` | No `agent-attention` with Mission Control on | Replaced, never both; `agent-complete` unchanged |
| `src/core/features/workbench/browser/window-scope.tsx` | Calls `useReportFocusedTask` | Main has no other view of the focused task |
| `packages/core/src/runtimes/acp/node/session/permission-broker.test.ts` *(new)* | A pending permission never expires | The in-app band waits as before |

## 131. Software factory I-A: harness and stage A scenarios (`sf/i-a`)

F10 and F15's stage A part as end-to-end tests. The harness is new
(`apps/emdash-desktop/tooling/factory-harness/`); only files inherited from Emdash are listed.

| File (under `apps/emdash-desktop/`) | Change | Why |
|---|---|---|
| `vitest.config.ts` | `factory` project | Runs the scenarios in `pnpm run test`, so in CI too |
| `package.json` | `test:factory` script | The one command that runs the harness |

## 132. Software factory build plan (`ninebrains/next-steps-gv5ga`)

Docs only. Adds the multi-lane plan under `agents/plans/software-factory/` and lists it in the agent
docs map.

| File | Change | Why |
|---|---|---|
| `agents/README.md` | Adds the `software-factory/` plan to the `plans/` list | The docs map must list every plan |

## 133. Software factory H-05: agent credentials (`sf/h-05`)

All of it is off unless `FACTORY_ENABLED` is on (SEC-49), except the longer secret deny list in
`sandbox-settings.ts` (Ninebrains' own file). Paths are under `apps/emdash-desktop/`.

| File | Change |
|---|---|
| `src/core/features/github/node/services/git-credential-server.ts` | An agent session's channel is served only a fine-grained PAT. The user's terminals and the app's own git operations are unchanged. |
| `src/core/features/github/api/node/services/git-credentials-service.ts` | `resolveSessionSpec` takes `agent`; an agent session with no account, or on "system", gets credential helpers scrubbed. |
| `src/core/features/conversations/node/tui-conversation-provider.ts` | Asks as an agent; gives the session `gh` with the fine-grained PAT or no login (an empty `GH_CONFIG_DIR`, placeholder `GH_TOKEN`); lets a lane launch replace the git credential spec; and starts a plain Claude task in ninebrains with no MCP servers or claude.ai connectors. On another host the project's remote URLs decide, and unreadable ones count as ninebrains. |
| `src/main/bootstrap/boot/phases/services.ts` | `getProjectRemoteUrls` reads the project's remotes on its own host for that check. |
| `src/core/features/conversations/node/tui-conversation-provider.test.ts` | Supplies `getProjectRemoteUrls`. |
| `src/core/features/automations/node/deployment-builder.ts` | Automations deploy disabled. |
| `src/main/gateway/desktop-workers.ts` | Starts the local automations runtime with `sessionsOff`. |
| `packages/core/src/runtimes/automations/node/{runtime,component,worker-spec}.ts` | `sessionsOff`: deployments are stored, nothing runs. |
| `packages/core/src/services/pty/api/tmux-commands.ts` | A session the app marks carries the `gh`, SSH and connector limits into tmux, with no `-e`-less fallback. |
| `src/core/features/github/api/node/services/git-credentials-service.test.ts` | Expects the `agent` mark on the session target. |
| `packages/core/src/runtimes/automations/node/runtime.test.ts` | `sessionsOff` case. |
| `packages/core/src/services/pty/api/tmux.test.ts` | Forwarded-limits case. |
| `src/core/features/conversations/node/wire-controller.ts` | `acp.attach` is refused. |
| `src/core/primitives/agents/api/agent-payload.ts` | `agentSupportsAcp` is false, so the UI offers no Chat UI. |

## 134. Software factory H-06: shared gate script and one host-wide lease set (`sf/h-06`)

`tooling/scripts/gated.mjs` (new) and `gate-slots.mjs` now share one lease set with the app's tests
gate (`gates/node/capabilities/command-slots.ts`). Those files are Ninebrains-only; only the file
inherited from Emdash is listed.

| File | Change | Why |
|---|---|---|
| `CONTRIBUTING.md` | Gate slot paragraph rewritten; new "Gated commands" section | Documents the shared slots, the config file, the 90-minute cap and how to point the `~/.claude` hook at `gated.mjs` |

## 135. Software factory H-07: workflow hygiene (`sf/h-07`)

Workflow changes ship as `agents/plans/software-factory/patches/H-07-*.patch` for Lucas to apply
(agents cannot push workflow files). `tooling/scripts/workflow-hygiene.test.mjs` (new) checks the
result.

| File | Change | Why |
|---|---|---|
| `CONTRIBUTING.md` | "CI and merging" no longer says the repository is private on the free plan | It is public, so a ruleset can require `ci-ok` |
| `.github/workflows/build-matrix.yml` (patch) | `actions/checkout` pinned to a SHA with `persist-credentials: false`; comment | Threat-model G12, G8 |
| `.github/workflows/code-consistency-check.yml` (patch) | Every action pinned to a SHA; `persist-credentials: false`; comment | G12, G8 |
| `.github/workflows/workspace-server-package-check.yml` (patch) | Every action pinned to a SHA; `persist-credentials: false`; comment | G12, G8 |
| `.github/workflows/release.yml` (patch) | `environment: release` on the `build` and `release` jobs, the two that read secrets | G10: a pushed branch's workflow cannot read release secrets once they live in the Environment |

## 136. Software factory H-10: Electron fuses, remote-debugging refusal, presence (`sf/h-10`)

Release builds fuse off the Node inspector and `NODE_OPTIONS`, load only an integrity-checked asar,
and refuse `--remote-debugging-port`/`-pipe`. `runAsNode` stays on: workers, the ACP adapters and
brain-mcp need it, so C11 stays open (H-11). New files (presence helper, release guard, fuses, profiling config, smoke) are
not listed.

| File (under `apps/emdash-desktop/`) | Change | Why |
|---|---|---|
| `electron-builder.config.ts`, `electron-builder.canary.config.ts` | `electronFuses: RELEASE_FUSES` | One fuse set for both channels |
| `package.json` | `package:profiling` script | The only build with the inspector on |
| `src/entry/main.ts`, `main.test.ts` | Exit before bootstrap on a remote-debugging switch | Same-user code could drive the renderer |
| `src/main/bootstrap/boot/phases/apply-identity.ts` | Dev builds are named `… Dev` | Own safeStorage item |
| `src/main/host/secrets/encrypted-app-secrets-store.ts`, `apps/emdash-desktop/src/main/host/secrets/encrypted-app-secrets-store.db.test.ts` | Optional key prefix, `dev:` in dev and profiling builds | They never load release secrets. Dev builds must re-add saved tokens once |
| `src/main/host/updates/update-service.ts` | Profiling build never updates | It must not become a daily install |
| `src/core/primitives/app-identity/api/app-identity.ts` | `profiling` variant | Own name and profile |
| `src/core/features/gates/node/capabilities/tests-sandbox.ts`, `.test.ts` | Seatbelt denies signals outside the sandbox and the app's mach services | A tests command could signal the app |
| `agents/workflows/flows.md` (repo root) | Profiling and fuse-smoke commands, and a note on the fused inspector | Maintainers need another way to profile main |

## 137. Software factory E-08: gate leases in the stall watchdog (`sf/e-08`)

A session whose process tree holds or waits for a gate slot is not stalled. The escalations slice,
`create-local-signals.ts` and the new `stall-gate-lease.test.ts` are Ninebrains-only, so no file
inherited from Emdash changes.

## 138. Software factory J-02: dispatch budgets, Pause, Resume with presence (`sf/j-02`)

Factory jobs (those with a `source`) pass the budgets before each dispatch; a tripped rule writes a
persisted Pause that only a presence-checked Resume clears. Wired only with `FACTORY_ENABLED`. New
files and Ninebrains-only slices (brain, mission-control, brain-core) are not listed.

| File (under `apps/emdash-desktop/`) | Change | Why |
|---|---|---|
| `src/core/manifests/shared/settings-contributions.ts` | Adds `ninebrains.factoryBudgets` and `ninebrains.factoryState` | Budgets, Pause record and day spend survive restarts |
| `src/core/services/settings/node/wire-controller.ts`, `wire-controller.test.ts` | Refuses renderer writes to `ninebrains.factoryState` | A generic settings write would skip the presence check (R5-4) |

## 139. Software factory J-03: GitHub issue intake (`sf/j-03`)

All of it is off unless `FACTORY_ENABLED` is on; the `intake` wire domain then answers
`unavailable`. New files (the plugin's `impl/github/intake.ts`, the intake slice,
`factory-issue-reader.ts`, `create-intake.ts`) are not listed.

| File | Change |
|---|---|
| `packages/plugins/src/issues/capabilities/issues.ts`, `types.ts`, `index.ts` | Optional reads: issues by label, one issue's label and edit history, a user's permission, repo admins. |
| `packages/plugins/src/issues/impl/github/index.ts` | Registers those reads. |
| `packages/plugins/src/issues/impl/github/index.test.ts` | Tests which 403s read as `forbidden`. |
| `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` | Builds intake; `resolveProjectRepositoryUrls` is lifted out of the pull-requests registration so both use it. |
| `apps/emdash-desktop/src/main/bootstrap/boot/wiring.ts` | Passes `intake` to the controllers. |
| `apps/emdash-desktop/src/core/manifests/node/controllers.ts`, `shared/domain-contracts.ts` | Registers the `intake` domain. |

## 140. Software factory K-01: job worktrees and unattended factory runs (`sf/k-01`)

No file inherited from Emdash is edited. The job worktrees reach upstream's Task service only
through the existing lanes `LaneTasksPort`. Everything is dark without `FACTORY_ENABLED`.

## 141. Software factory K-01 review fixes (`sf/k-01`)

- `packages/core/src/runtimes/workspace-registry/node/runtime.ts`: `resolveProjectConfigFor` drops
  the lifecycle scripts and `shellSetup` for worktrees created on a `factory/` branch, so a job's
  files are never run outside its sandbox.
  `packages/core/src/runtimes/workspace-registry/node/api/delete-worktree.contract.test.ts` covers it.

## 142. Software factory K-01: STOP during verification, preserved files (`sf/k-01`)

- `packages/core/src/runtimes/workspace-registry/node/runtime.ts`: `finalizeWorktreeCreation` forces
  `preservePatterns` to `[]` for `factory/` branches, so no `.env` or other preserved file is copied
  into a factory worktree. `packages/core/src/runtimes/workspace-registry/node/api/delete-worktree.contract.test.ts` covers it.

## 143. Software factory K-02: gates on headSha, squash commit, secret scan, draft PR (`sf/k-02`)

A factory job's gates now run on a clean checkout of the worker's HEAD; after they pass, main
pushes one squash commit of its own with the builder PAT and opens a draft PR. All of it is dark
without `FACTORY_ENABLED`. New files (the landing slice's `node/`) are Ninebrains-only.

| File | Change | Why |
|---|---|---|
| `packages/core/src/services/exec/api/index.ts` | Exports `hardenGitExec` | The push goes through the T36 hardening |
| `apps/emdash-desktop/src/main/host/secrets/encrypted-app-secrets-store.ts`, `apps/emdash-desktop/src/main/host/secrets/encrypted-app-secrets-store.db.test.ts` | `listSecretValues()` | The push is scanned for every secret main holds |
| `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` | Passes `builderToken` (the project's GitHub account token) | Main's push credential |
| `apps/emdash-desktop/src/main/bootstrap/boot/wiring.ts` | Passes the landing service to the controllers | `landing.status` |

## 144. Software factory K-03: landing state, requeues, merge detection (`sf/k-03`)

Main polls each open factory PR, moves `Job.landing`, requeues on red CI or a conflict, takes a
ready PR out of draft with the builder PAT and records merges made in the GitHub UI. All of it is
dark without `FACTORY_ENABLED`. New files (the landing slice's `node/`) are Ninebrains-only.

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` | Passes `clients.pullRequests` to the Ninebrains services | The landing poll reads synced PR data |

## 145. Software factory V-04: Settings → Factory and Stats (`sf/v-04`)

Settings → Factory saves intake through J-03's presence-checked `intake` domain and the caps through
the app settings; Mission Control gets a Stats popover. Both show only with `FACTORY_ENABLED`. New
files and Ninebrains-only slices (brain, intake, mission-control) are not listed.

| File (under `apps/emdash-desktop/`) | Change | Why |
|---|---|---|
| `src/core/features/settings/browser/search/settings-search.ts` | Better description and keywords on the Factory entry | Search finds repositories and maintainers |

## 146. Software factory I-B: stage B scenarios (`sf/i-b`)

| File                                             | Change                                                                  | Why                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `apps/emdash-desktop/vitest.config.ts`           | `browser` project includes `tooling/factory-harness/**/*.browser.test.tsx` | F20 renders the Mission Control surfaces in a real browser               |
| `apps/emdash-desktop/tsconfig.{node,browser}.json` | That file moves from the Node program to the browser program          | It imports renderer components, which the Node program must not see      |

## 147. Software factory C0-C: runtime contracts and command table

The factory runtime (`packages/core/src/runtimes/factory/`), `apps/workspace-server/src/factory/`
and `apps/workspace-server/src/commands/` are new fork code. Files inherited from Emdash that
changed:

- `apps/workspace-server/src/index.ts`: a table loads one file per new command
  (`Ninebrains:` comments). The existing commands are unchanged.
- `apps/workspace-server/src/config.ts`: eight command names and the factory keys, returned under
  `factory` only when one is set. A factory command's argv skips the serve option parser and is
  returned as `args`.
- `apps/workspace-server/src/config.test.ts`: cases for the factory keys and command argv.
- `apps/emdash-desktop/src/core/features/machines/browser/pages/machine-details-page.tsx`: a
  Devices section, shown only with `FACTORY_ENABLED` (placeholder panel in `../devices/`, V-02's).
- `apps/emdash-desktop/src/core/features/machines/browser/pages/machine-details-page.browser.test.tsx`:
  one case for that flag.
- `packages/core/package.json`, `packages/core/tsdown.config.ts`: the `runtimes/factory/node` and
  `runtimes/factory/testing` entry points.

## 148. Software factory N-02: WebSocket wire transport (`sf/n-02`)

`websocketTransport` and `openWebSocketTransport` for Wire, written against the native `WebSocket`
shape, and the server half (`apps/workspace-server/src/factory/gateway/websocket.ts`, on `ws@8.21.0`,
MIT, already in the lockfile transitively). Nothing listens yet: N-03 wires it. New files are fork
code. Files inherited from Emdash that changed:

- `packages/wire/src/api/transports/stream.ts`: an optional `maxFrameBytes` (default unchanged).
- `packages/wire/src/api/transports/reconnecting.ts`: a `SERIALIZATION` failure from `post` is
  rethrown without dropping the link.
- `packages/wire/src/api/connect.ts`: a `SERIALIZATION` failure from `post` rejects only that call
  or blob frame; the connection stays connected and holds nothing.
- `packages/wire/src/api/serve.ts`: a result the transport refuses with `SERIALIZATION` is answered
  with that error instead of leaving the caller to time out.
- `packages/wire/src/api/transports/index.ts`, `packages/wire/src/api/index.ts`,
  `packages/wire/src/rpc/index.ts`: exports.
- `apps/workspace-server/package.json`, `pnpm-lock.yaml`: `ws` (Node has no WebSocket server) and
  `@types/ws` (dev).
- `apps/emdash-desktop/vitest.config.ts`: a `globalSetup` on the browser project that runs the
  WebSocket peer (`apps/workspace-server/src/factory/gateway/websocket-test-peer.ts`).

## 149. Software factory N-03: phone gateway (`sf/n-03`)

No file inherited from Emdash changes. The gateway is in
`apps/workspace-server/src/factory/gateway/` (new); it adds two optional `DeviceService` methods and
an `admit` argument to `acceptFactoryConnection` in Ninebrains' own factory runtime.

## 150. Software factory N-03: review fixes (`sf/n-03`)

No file inherited from Emdash changes. In Ninebrains' factory handshake and gateway, an unpaired
connection is rate limited per IP and closes after one `devices.register` call or 5 s, and a failed
hello closes the connection instead of crashing the process.

## 151. Software factory E-01: audit log path (`sf/e-01`)

- `apps/workspace-server/src/config.ts`: `EMDASH_WS_AUDIT_LOG_PATH`, one more factory key. The host
  image points it at its append-only file, so the factory cannot rewrite its own audit log.
- `apps/workspace-server/src/config.test.ts`: the case for that key.

## 152. Software factory N-04: pairing, passkeys and the desktop client (`sf/n-04`)

Everything else is fork code: `packages/core/src/runtimes/factory/`,
`apps/workspace-server/src/commands/authorize-desktop.ts` and
`apps/emdash-desktop/src/core/features/machines/node/factory-identity/`. Files inherited from Emdash
that changed:

- `packages/core/package.json`, `pnpm-lock.yaml`: `@simplewebauthn/server@14.2.1` (MIT, no install
  script), which verifies passkey registrations and assertions; nothing in the repo parsed COSE keys
  or attestation. Its `@peculiar/asn1-schema` must resolve to the same version as its
  `@peculiar/asn1-ecc` (2.11.1). pnpm first reused the older 2.7.0 that `webcrypto-core` had locked,
  and then every ECDSA signature failed with "Cannot get schema for 'ECDSASigValue'". The tests in
  `node/devices/sqlite.test.ts` fail if that comes back.
- `packages/core/package.json`, `packages/core/tsdown.config.ts`: the `runtimes/factory/api/webauthn`
  entry point; the package stays external to Core's own build.

## 153. Software factory N-05: web push (`sf/n-05`)

Everything else is fork code in `packages/core/src/runtimes/factory/`. Files inherited from Emdash
that changed:

- `packages/core/package.json`, `pnpm-lock.yaml`: `web-push@4.0.0` (MPL-2.0, used unmodified, no
  install script) and `@types/web-push` (dev). It does the RFC 8291 encryption and the VAPID
  signature; nothing in the repo did, and hand-rolling them in a critical path was refused (decision
  R2-18).
- `packages/core/tsdown.config.ts`: the package stays external to Core's own build.

## 154. Software factory E-03: desktop escalation bridge (`sf/e-03`)

The bridge is fork code: `apps/emdash-desktop/src/core/features/escalations/node/` and
`apps/emdash-desktop/src/main/bootstrap/boot/ninebrains/`. `canonicalJson` moved from the factory
runtime to `packages/core/src/primitives/canonical-json/`, because one runtime may not import
another. Files inherited from Emdash that changed:

- `packages/core/src/runtimes/acp/api/models/permissions.ts`: an optional `bound` on a permission
  request: the tool, its call id, its input as canonical JSON (at most 16 KiB) and the session epoch.
- `packages/core/src/runtimes/acp/node/session/permission-broker.ts`: computes `bound`. It is absent
  when the agent sent no input or the input is too large, so such a request is never on the phone.
- `packages/core/src/runtimes/acp/node/session/cell.ts`: gives the broker the provider id and adds
  `bound` to the request it publishes. How a request is shown and answered in the app is unchanged.
- `packages/core/src/runtimes/acp/node/session/permission-broker.test.ts`, `cell.test.ts`: the cases.
- `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts`: creates the factory client, the
  bridge and the fleet publisher, only with `FACTORY_ENABLED` and a stored gateway URL.

## 155. Software factory E-03: what a phone approval names (`sf/e-03`)

- `packages/core/src/primitives/acp-transcript/api/normalized-event.ts`: an optional `toolName` on
  `tool_call`, `tool_update` and `subagent`: the provider's own name for the tool.
- `packages/plugins/src/agents/impl/claude/acp-transform.ts`: sets it from
  `_meta.claudeCode.toolName`. For a shell call the title is the model's own `description`.
- `packages/core/src/runtimes/acp/node/session/cell.ts`: passes it to the permission broker.
- `packages/core/src/runtimes/acp/node/session/permission-broker.ts`: signs that name, or else the
  ACP `kind`, never the title. Without a name, a request whose input does not say what would run has
  no `bound`, so it is answered only in the app: Codex MCP approvals and forms, a command without its
  text, SOCKS network access, and any tool of kind `other`.
- `packages/core/src/runtimes/acp/api/models/permissions.ts`: comments.
- `permission-broker.test.ts`, `cell.test.ts` and Claude's `acp-transform.test.ts`: the cases. Two
  Claude cases that expected an unchanged event now expect the added `toolName`.

## 156. Software factory E-06: host heartbeat, dead-man, Pause, alarms (`sf/e-06`)

No Emdash file changed. Everything is in the factory runtime
(`packages/core/src/runtimes/factory/`) and `apps/workspace-server/src/factory/`, both fork-only.

## 157. Software factory P-01: monitor secrets and tokens (`sf/p-01`)

The secret store, token minter and send-identity check (`runtimes/factory/node/secrets/`) are new
fork code. Files inherited from Emdash that changed:

| File | Change | Why |
|---|---|---|
| `packages/shared/src/logger/redact.ts`, `redact.test.ts` | Redacts Slack app, Linear and stateless `ghs_<appId>_<JWT>` GitHub installation tokens (`Ninebrains:` comments) | The host holds all three (SEC-54) |
| `apps/workspace-server/src/config.ts` | `sentinelAppId` factory key | The App JWT needs the Sentinel App's id |

## 158. Live replicas ignore a refetched snapshot older than what they hold (`sf/p-01`)

| File | Change | Why |
|---|---|---|
| `packages/wire/src/live/follower.ts` | The resync loop skips a snapshot of the same generation with a lower sequence than the cursor | An update can overtake the snapshot reply. The replica then went back, and terminal output stayed missing until the next output (tmux's redraw 5 s later, which failed the shared-host test) |
| `packages/wire/src/live/state/source.ts` | `reseed` always advances the generation, like `LiveLogSource` | Two reseeds in one millisecond would otherwise look like an older snapshot |
| `packages/wire/src/live/log/live-log.test.ts`, `packages/wire/src/live/state/live-state.test.ts` | One case each | Guard both |

## 159. Software factory P-02: Sentinel GitHub source (`sf/p-02`)

No file inherited from Emdash changed. The GitHub source, the monitor's config, cursors and
send-identity wiring (`packages/core/src/runtimes/factory/node/monitor/`, `node/db.ts`) and the edits
to `api/`, `node/secrets/github-app.ts` and `docs/THREAT-MODEL.md` are all fork code. `node/db.ts` is
byte-identical to E-01's, so either branch may merge first.

## 160. Software factory P-03: Sentinel Linear and Slack sources (`sf/p-03`)

No file inherited from Emdash changed. The two sources (`packages/core/src/runtimes/factory/node/monitor/`)
and the edits to `api/monitor.ts`, `api/runtime.ts` and `docs/THREAT-MODEL.md` are fork code. The Linear
query mirrors `packages/plugins/src/issues/impl/linear/queries.ts` instead of importing it, because
`@emdash/plugins` depends on `@emdash/core`.

## 161. Software factory P-04: rules, digest and triage (`sf/p-04`)

The rules, pipeline, proposals and triage unit (`packages/core/src/runtimes/factory/`,
`apps/workspace-server/src/commands/triage.ts`) are fork code. Files inherited from Emdash that changed:

| File | Change | Why |
|---|---|---|
| `packages/core/package.json`, `pnpm-lock.yaml` | `@emdash/gates-core` as a workspace dependency | The triage prompt uses the one existing fence for untrusted text (SEC-19) instead of a second copy |
| `packages/core/tsdown.config.ts` | `@emdash/gates-core` in the external list (`Ninebrains:` comment) | As for `@ninebrains/brain-core` |
| `apps/workspace-server/scripts/package.ts`, `package-helpers.ts`, `package.test.ts` | Builds `@emdash/core...` instead of a fixed list of three packages (`Ninebrains:` comments) | On a clean checkout `gates-core` and `brain-core` had no `dist`, so the server bundle kept them as externals and packaging failed. `sf/o-01` adds only `brain-core` to the old list: on conflict keep this version |

## 162. Software factory P-05: drafts and send-on-verdict (`sf/p-05`)

No file inherited from Emdash changed. The draft service (`packages/core/src/runtimes/factory/node/drafts/`)
and the edits to `api/`, `node/audit/`, `node/monitor/index.ts`, `node/secrets/send-identity.ts` and
`docs/THREAT-MODEL.md` are fork code.

## 163. Software factory M-01: phone PWA scaffold and pairing (`sf/m-01`)

The phone app (`apps/mobile/`) is new fork code, picked up by the existing `apps/*` workspace glob.
It ships dark: nothing serves it until the factory gateway exists. Files inherited from Emdash that
changed:

| File             | Change                                                                  | Why                     |
| ---------------- | ----------------------------------------------------------------------- | ----------------------- |
| `pnpm-lock.yaml` | New `apps/mobile` importer; every package is one the repo already uses | The app's dependencies |

The app's browser tests are skipped under `CI`, as in `packages/chat-ui`. The `test-browser` matrix
entry that runs them is not applied: it is in
`agents/plans/software-factory/patches/M-01-mobile-browser-tests.patch` (swarm rule 12).

## 164. Software factory M-02: Needs you on the phone (`sf/m-02`)

Everything else is fork code in `apps/mobile/`. Files inherited from Emdash that changed:

- `pnpm-lock.yaml`: `react-markdown@10.1.0` (MIT, no install script) for `@emdash/mobile`. The
  version was already locked for `packages/ui`. `@emdash/ui`'s own `Markdown` cannot be used on the
  phone: it renders links and images and brings mermaid, shiki and katex.

## 165. Software factory M-03: phone fleet, digest, status and Pause (`sf/m-03`)

No file inherited from Emdash changed. The screens are in `apps/mobile/`, which is new fork code
(§163), and need no new dependency.

## 166. Software factory V-02: Devices and phone pairing on the desktop (`sf/v-02`)

Everything else is fork code: `src/core/features/machines/{api/factory-host.ts,browser/devices/}`,
`src/core/features/machines/node/factory-identity/` and `src/main/bootstrap/boot/ninebrains/`. Files
inherited from Emdash that changed, all under `apps/emdash-desktop/`:

- `package.json`, `pnpm-lock.yaml`: `uqr@0.1.3` (MIT, no dependencies, no install script) turns the
  pairing address into QR modules inside the renderer. Nothing in the repo makes QR codes, and an
  online service would see the pairing code.
- `src/core/features/machines/browser/pages/machine-details-page.tsx`: the Devices panel gets the
  machine, the other machines' names and the workspace server's version.
- `src/core/features/machines/browser/pages/machine-details-page.browser.test.tsx`: opens Devices.
- `src/core/manifests/shared/domain-contracts.ts`: the `factoryHost` domain.
- `src/core/manifests/node/controllers.ts`: its controller; it answers `unavailable` when boot made
  no service.
- `src/main/bootstrap/boot/phases/services.ts`, `src/main/bootstrap/boot/wiring.ts`: the service,
  made only with `FACTORY_ENABLED`.

## 167. Software factory V-05: the host in Mission Control and Settings (`sf/v-05`)

The slice (`src/core/features/mission-control/`), its Settings sections
(`src/core/features/settings/browser/factory/`), the main-process service
(`src/main/bootstrap/boot/ninebrains/mission-control-host.ts`) and the factory runtime's new
`monitor.config` read are fork code. Everything stays behind `FACTORY_ENABLED`. Files inherited from
Emdash that changed, all under `apps/emdash-desktop/`:

| File | Change | Why |
|---|---|---|
| `src/core/manifests/shared/domain-contracts.ts` | The `missionControl` domain | Its Wire contract |
| `src/core/manifests/node/controllers.ts` | Its controller, and an optional `missionControl` in the context | Without the service it answers "unavailable" |
| `src/main/bootstrap/boot/phases/services.ts` | Creates the service next to the factory host client | It needs that client, the Brain and the jobs |
| `src/main/bootstrap/boot/wiring.ts` | Passes it to the controllers | |

## 168. Software factory V-05: long gate leases in the banner (`sf/v-05`)

Mission Control's one banner also lists this Mac's H-06 gate slots held for more than 30 minutes
(R5-26), by process or, for a command the app runs itself, as run by Ninebrains. The reader
(`longHeldLeases` in `src/core/features/gates/node/capabilities/command-slots.ts`)
and the slice are fork code. One file inherited from Emdash changed, under `apps/emdash-desktop/`:

| File | Change | Why |
|---|---|---|
| `src/main/bootstrap/boot/phases/services.ts` | Passes `longHeldLeases` to the Mission Control service (section 167) | The gates slice owns the lease files |

## 169. Software factory J-05: host Pause and proposals on the desktop (`sf/j-05`)

Everything else is fork code: `src/core/features/intake/node/{host-pause,host-proposals}.ts`, the Brain
slice's Resume and `src/main/bootstrap/boot/ninebrains/`. Files inherited from Emdash that changed, all
under `apps/emdash-desktop/`:

- `src/main/bootstrap/boot/phases/services.ts`: creates the factory client before intake and gives it to
  `createIntake`, only with `FACTORY_ENABLED` and a stored gateway URL.

`ninebrains/create-factory-host.ts` is the part of `sf/e-03`'s file of that name that J-05 needs, so on
conflict keep E-03's, and in `services.ts` call it before `createIntake` with
`factoryClient: factoryHost?.client`. `onConnected` in the factory client and `factory-host-fixture.ts`
are byte-identical to E-03's. `sf/v-02` makes the client in `create-factory-host-service.ts` and can
replace it while the app runs: there must be one client, and intake must follow the one that is current.

## 170. Software factory O-01: host image (`sf/o-01`)

One file inherited from Emdash changed:

- `apps/workspace-server/scripts/package.ts`: builds `@ninebrains/brain-core` before
  `@emdash/core`. Without it the server bundle is not self-contained (C0-C's factory contracts).

`apps/workspace-server/image/`, its tests and
`apps/workspace-server/docs/host-image.md` are new fork code. `host-setup/setup-wsl.sh`, itself fork
code, is now `setup-linux.sh` (with `--sha256`); the old name stays as a wrapper.

## 171. Software factory O-04: catalog.db backup and restore (`sf/o-04`)

`backup`, `restore` and `doctor` (the backup's age only) replace C0-C's stubs. They and
`src/daemon/catalog-backup.ts`, the timer units in `image/units/` and `docs/catalog-backup.md` are
new fork files. One file inherited from Emdash changed:

- `apps/workspace-server/vitest.config.ts`: aliases `better-sqlite3` to the system-Node copy, as
  `packages/core` does (`Ninebrains:` comment).

## 172. Software factory O-05: release workflow, host image workflow and runbooks (`sf/o-05`)

Workflow changes ship as `agents/plans/software-factory/patches/O-05-*.patch` for Lucas to apply.
`apps/workspace-server/scripts/github-release.test.ts` (fork code) judges the workflows with the
patches applied. `host-image.yml`, `docs/zephyr-host.md` and `docs/host-image.md` are fork code.

| File | Change | Why |
|---|---|---|
| `apps/workspace-server/scripts/package.ts`, `apps/workspace-server/scripts/package-helpers.ts`, `apps/workspace-server/scripts/package.test.ts` | Optional `--mobile <dir>` copies a built phone app into the artifact as `mobile/` | The factory gateway serves it from the root-owned server version |
| `apps/workspace-server/docs/packaging.md` | Documents `--mobile`, attestation and the frozen channel pointers | Follows the release workflow patch |

## 173. Software factory O-06: pinned host upgrade, rollback and doctor (`sf/o-06`)

One file inherited from Emdash changed:

- `apps/workspace-server/src/index.ts`: control characters in the final error message are replaced
  (`Ninebrains:` comment), because `upgrade` and `rollback` print it on root's terminal.

`upgrade`, `rollback` and `doctor` replace C0-C's stubs; they,
`src/daemon/{host-system,host-upgrade,host-databases,host-doctor,claude-probe}.ts`,
`src/factory/probe.ts` and the edits to `src/factory/main.ts` and `image/` (all under
`apps/workspace-server/`) are fork code.

## 174. Software factory I-C: stage C merge and scenarios (`sf/i-c`)

The scenarios (`apps/emdash-desktop/tooling/factory-harness/`) are fork code. Files inherited from
Emdash that this change edits:

| File | Change | Why |
|---|---|---|
| `apps/emdash-desktop/src/main/bootstrap/boot/phases/services.ts` | Starts the factory host before intake, and gives intake and Mission Control the host service instead of a client (`Ninebrains:` comments) | They follow the current client, so an address set, changed or removed while the app runs reaches them at once |
| `apps/workspace-server/scripts/package.ts` | Keeps both `coreBuildFilter` (section 161) and `--mobile` (section 172) | Both lanes edited the same lines |
| `apps/emdash-desktop/package.json` | `nx` `test` inputs add `apps/mobile` and `apps/workspace-server/src` | The factory harness imports both, so a change there must run the desktop tests and not hit the cache |

The merge and its follow-up changed these fork files:

| File | Change |
|---|---|
| `packages/core/src/runtimes/factory/api/{runtime,services}.ts`, `api/fakes/services.ts` | One composition of heartbeat, monitor, delivery and fleet |
| `packages/core/src/runtimes/factory/node/fleet/index.ts` | A monitor status that throws no longer stops the heartbeat |
| `packages/core/src/runtimes/factory/api/digest.ts`, `apps/mobile/src/fleet/digest.tsx`, `apps/emdash-desktop/src/core/features/mission-control/browser/mission-control-list.tsx` | The phone and the app fold the digest with one function |
| `apps/emdash-desktop/src/core/features/landing/node/landing-git.ts` | A copy of verified objects is judged by git's exit codes, not by a pipe that closes early |
| `apps/emdash-desktop/src/core/features/machines/node/factory-identity/host-service.ts`, `src/core/features/intake/node/intake-service.ts`, `src/main/bootstrap/boot/ninebrains/{create-intake,factory-readiness}.ts` | `follow`: intake's host Pause and proposals start and stop with the attached host |
| `apps/mobile/src/{app,fleet/home}.tsx`, `app.css`, `lib/host.ts` | One home with M-02's and M-03's tabs; `needs-you/home.tsx` is gone |
| `apps/emdash-desktop/src/core/features/machines/node/factory-identity/client.ts` | One client for V-02's service and E-03's bridge |
| `apps/emdash-desktop/src/main/bootstrap/boot/ninebrains/create-factory-host.ts`, `mission-control-host.ts` | One host attachment, followed while the app runs; one resume path |

## 175. The activation tests stop cutting real teardowns off at 500 ms (`sf/fix-teardown-race`)

"concurrent activate and deactivate" failed on CI with `order-log` holding only `prepare`: its
teardown ran past the suite's 500 ms default time-box, was killed, and deactivation succeeds anyway
by design.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/api/activation.contract.test.ts` | The suite default is the production teardown time-box; only the hanging-teardown test sets 500 ms. The concurrent test also asserts no notices | §18 gave one test its own bound and left every other test on the 500 ms one; a future failure now shows the notice that says why |

## 176. Software factory R-03: guide, runbook and architecture docs (`sf/r-03`)

The new pages in `docs/guide/` and `agents/architecture/factory-runtime.md` are fork files. One file
inherited from Emdash changes:

| File | Change | Why |
|---|---|---|
| `agents/README.md` | Lists `architecture/factory-runtime.md`; the `software-factory/` entry links its status | The docs map must list every topic page |

## 177. Chat UI sessions with the terminal limits, and F10's dialog (`sf/gap-approvals`)

Replaces the ACP refusal of §133. With `FACTORY_ENABLED` off, no session carries `limits` and nothing
requires them. The decision is in a fork file, `conversations/node/acp-agent-limits.ts`.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/acp/api/schemas.ts` | Optional `limits` on the start input | H-05's limits must travel to the process that starts the agent |
| `packages/core/src/runtimes/acp/node/connection/source.ts` | Applies the limits last to the agent's environment and its terminals; refuses a session without them under `requireLimits`; the cache key holds a hash of them | One place starts every ACP agent process, and a process must not be shared across limits |
| `packages/core/src/runtimes/acp/node/runtime/session-materializer.ts` | `noMcp` sends no MCP servers; adds the provider's `limitSession` to new and loaded sessions, and refuses a provider without it | The CLI loads its own MCP servers and plugins unless told not to |
| `packages/core/src/runtimes/acp/node/{component,worker-spec,worker-spec.test}.ts`, `node/runtime/{runtime,types}.ts` | Pass `requireLimits` through | Automations and restored sessions fail closed |
| `packages/core/src/services/agent-plugins/api/plugins/capabilities/acp.ts` | Optional `IAcpBehavior.limitSession` | Each adapter has its own way to pass such options |
| `packages/plugins/src/agents/impl/claude/index.ts` | `limitSession`: `strictMcpConfig` and `enabledPlugins` | The same flags as a terminal session |
| `packages/plugins/src/agents/impl/claude/hooks.ts`, `hooks.test.ts` | Reads `notification_type` before the message text | F10: an elicitation dialog was read as `idle_prompt` |
| `apps/emdash-desktop/src/core/features/conversations/node/wire-controller.ts`, `wire-controller.test.ts` | `acp.attach` adds the limits or refuses; the target says whether a person started the task; `getProviderEnv` became `getProviderConfig` | Skipped plugins and extra arguments are needed too |
| `apps/emdash-desktop/src/core/manifests/node/controllers.ts` | Gives the controller the provider config and the git credential resolver | As above |
| `apps/emdash-desktop/src/main/gateway/desktop-workers.ts` | `requireLimits: FACTORY_ENABLED` for the local ACP worker | As above |
| `apps/emdash-desktop/src/core/primitives/agents/api/agent-payload.ts` | `agentSupportsAcp` is upstream's again; new `offersChatUi` | Offers Chat UI where main allows it |
| `apps/emdash-desktop/src/core/features/conversations/browser/create-conversation-modal.tsx`, `apps/emdash-desktop/src/core/features/tasks/contributions/browser/task-config/initial-conversation-section.tsx`, `apps/emdash-desktop/src/core/features/automations/browser/useAutomationFormState.ts` | Use `offersChatUi` | Not on another host, and never for an automation |
| `agents/architecture/acp-runtime.md` | The process cache identity includes the session limits | Matches `connection/source.ts` |

## 178. A factory host works from `host.env` alone (`sf/gap-host`)

The image, `doctor`, the Devices screen and the factory docs are fork files. One file inherited from
Emdash changes:

| File | Change | Why |
|---|---|---|
| `apps/workspace-server/tsdown.config.ts` | Defines `ws`'s own switches `WS_NO_BUFFER_UTIL` and `WS_NO_UTF_8_VALIDATE` at build time | The gateway bundles `ws`, which asks for two native add-ons that no artifact ships. `package.ts` refused the bundle, so no server could be packaged or put in an image |

## 179. Three races behind tests that failed now and then (`sf/gap-tests`)

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.ts`, `delete-worktree.ts` | `git worktree prune` runs only when a listed worktree's directory is gone, and never during a `git worktree add` in that repository | Git makes a new worktree's admin directory before it locks it. The prune of one creation (or deletion) could delete the entry another creation was making, which then failed with `could not open '.git/worktrees/<name>/gitdir'` and left its branch behind |
| `packages/core/src/runtimes/workspace-registry/node/git-schedule.ts`, `git-context.ts` | `WorktreePruneLocks`, one per git context | Adds still run together; only a prune that is needed waits for them |
| `packages/core/src/services/config-model/node/config-model.ts` | `watchConfigFile` also compares the file's stat every 500 ms | On macOS `fs.watch` starts in the background and drops what happens before that, so an edit of the host settings could stay unseen until the next one |
| `packages/core/src/runtimes/host-settings/node/runtime.ts` | Comment only | It said there is no poll |
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.test.ts`, `packages/core/src/services/config-model/node/config-model.test.ts` | Tests for both | |

The fake agent in `shared-host.db.test.ts` (fork code) handles SIGWINCH before it reads its size.
tmux starts an agent at 80x24, and Node lost a resize that came between the two.

## 180. The worktree prune check follows git's own rule (`sf/gap-tests`)

Section 179 pruned only when a worktree's directory was gone. Git calls an entry stale when the
worktree's `.git` is gone, so a deleted worktree whose directory came back (a dev server writing its
cache during the `rm -rf`) kept its branch, and every later creation on that branch failed.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.ts` | `pruneStaleWorktrees` checks `<worktree>/.git` of each linked worktree that is not locked | Clears such an entry again; a locked worktree on an unmounted drive, or an add in flight, causes no prune |
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.test.ts` | Tests for creation, deletion and a locked worktree | |

## 181. A creation survives a prune started by someone's commit (`sf/gap-tests`)

Since git 2.54, automatic maintenance runs `git worktree prune` after any commit when it sees an
entry to prune. An entry that `git worktree add` has made and not yet locked looks like one. So an
agent's commit could delete it: the creation failed with `could not open
'.git/worktrees/<name>/locked'` and left its branch behind. Section 179 covers only the app's own
prunes.

| File | Change | Why |
|---|---|---|
| `packages/core/src/runtimes/workspace-registry/node/git-schedule.ts`, `create-worktree.ts` | That error runs the add again, on the branch the first try made | The prune runs in another process, so no lock in the app can hold it back |
| `packages/core/src/runtimes/workspace-registry/node/create-worktree.test.ts` | Tests for a new and an existing branch; the test's own git calls run no maintenance | The setup's commit pruned the unfinished entry the test had made (CI, git 2.56.1) |
