/**
 * Ninebrains fork switches for Emdash features that need Emdash-hosted infrastructure. Each one
 * stays off until Ninebrains runs its own service for it. Every use is listed in
 * docs/UPSTREAM-PATCHES.md. Typed as `boolean` so type-aware lint does not treat the guarded
 * code as dead.
 */

/**
 * Auto-update from Advance-Labs/ninebrains GitHub Releases, signed with Ninebrains' own Ed25519 key
 * (docs/SIGNING.md, "Our own update signature"). The updater stages a verified installer on
 * download and applies it at the next launch; nothing is installed without the signed digest.
 */
export const UPDATES_ENABLED: boolean = true;

/**
 * Entry points to the Brain, the Planner and the Lanes grid: the home "Open Planner" action, the
 * "Brain TUI" menu items, and the `lanes.open`, `planner.open` and `task.openBrain` commands. Off
 * since 2026-12-24: the flow was too unintuitive to use. The features still ship; only the ways
 * in are hidden. Setting localStorage `ninebrains.brainUi` to `on` and reloading brings them back;
 * the e2e harness does this, since its suites drive the Brain and Lanes.
 */
export const BRAIN_UI_ENABLED: boolean =
  typeof localStorage !== 'undefined' && localStorage.getItem('ninebrains.brainUi') === 'on';

/** Stage A: Mission Control view (plan software-factory). */
export const MISSION_CONTROL_ENABLED: boolean = false;

/**
 * Stages B and C: intake, landing, host factory, monitor, phone (SEC-48..55). Turning it on
 * implies `MISSION_CONTROL_ENABLED`.
 */
export const FACTORY_ENABLED: boolean = false;

/** Emdash account sign-in against Emdash's auth server. Ninebrains has no account server. */
export const HOSTED_ACCOUNT_ENABLED: boolean = false;

/** Usage telemetry settings. No telemetry endpoint is configured, so there is nothing to toggle. */
export const TELEMETRY_SETTINGS_ENABLED: boolean = false;

/**
 * SEC-26: v0.1 loads bundled discipline packs only. User packs from
 * `<userData>/ninebrains/packs` stay off until pinned installs with integrity
 * checks exist (docs/THREAT-MODEL.md, T20).
 */
export const USER_PACKS_ENABLED: boolean = false;

/**
 * Lever B of model routing (docs/plans/2026-09-12-model-routing.md): model profiles with the
 * user's own API keys, Settings → Models' profile list, and the API-key lane mode. Lever A (the
 * subagent tier) is always on.
 *
 * Was `import.meta.env.DEV` (a build-time hold-back) until 2026-09-15: with SEC-39 through SEC-45
 * enforced and independently reviewed and the reviewer pin shipped (PR #4, T40), there is no
 * remaining reason to compile the feature out of release builds. This flag now just marks "the
 * code ships in this build" and stays `true` everywhere; the real on/off switch a user sees is
 * the `ninebrains.routing` app setting's `profilesEnabled` field (default `false`,
 * `docs/plans/2026-09-15-routing-usability.md`), which every call site below reads live, not at
 * boot. A user turns it on in Settings → Models; nothing changes until they also add a profile
 * (T47). SEC-08 still holds: that setting is reachable only through the app-settings wire
 * controller, which has no `BrainOp` counterpart, so no lane or Brain token can flip it.
 */
export const MODEL_PROFILES_ENABLED: boolean = true;
