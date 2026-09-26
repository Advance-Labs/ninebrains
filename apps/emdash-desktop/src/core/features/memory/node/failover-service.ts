import { currentProvider, type MemoryProvider } from '../api/claude-mem';
import {
  EMPTY_MEMORY,
  applied,
  decide,
  inferPreferred,
  observe,
  type FailoverDecision,
  type FailoverMemory,
} from '../api/failover';
import {
  claudeMemPaths,
  clearCooldownFor,
  isClaudeMemInstalled,
  readCooldowns,
  readHealth,
  readSettings,
  writeProvider,
  type ClaudeMemPaths,
} from './claude-mem-store';

/**
 * Keeps claude-mem observing when a provider runs out of allowance.
 *
 * The loop is deliberately dull: read three files, ask the pure policy in
 * `api/failover.ts` what to do, and at most rewrite one key. All of the
 * judgement lives in the policy, so this file has nothing to reason about
 * beyond timing, consent and reporting.
 *
 * Lifetime is the app's, deliberately. claude-mem's own worker outlives the
 * window, so a provider that dies while Ninebrains is closed stays dead until
 * the next launch. That covers the case that matters — a provider running out
 * mid-session, while you are running agents — without installing a background
 * agent that outlives an uninstall.
 */

/** Cheap enough to run often; slow enough that it is invisible. Three small reads. */
export const POLL_INTERVAL_MS = 30_000;

export interface FailoverDeps {
  /** `'allowed'` gates every write. Read live, so revoking consent takes effect at once. */
  consent(): 'unset' | 'allowed' | 'denied';
  /** The provider to return to, or null to adopt whatever is configured on first run. */
  preferred(): MemoryProvider | null;
  /** Persists the provider we adopted, so a restart still knows where home is. */
  rememberPreferred(provider: MemoryProvider): void;
  /** Fires once, the first time claude-mem is seen with consent still `unset`. */
  requestConsent(): void;
  /** Tells the user what changed. They did not ask for this switch. */
  notify(event: FailoverEvent): void;
  onError(context: string, error: unknown): void;
  paths?: ClaudeMemPaths;
  now?(): number;
}

export interface FailoverEvent {
  readonly from: MemoryProvider;
  readonly to: MemoryProvider;
  readonly returning: boolean;
  readonly reason: string;
}

export interface FailoverService {
  /** Runs one poll. Exposed so tests drive the loop instead of waiting on a timer. */
  tick(): void;
  start(): void;
  stop(): void;
  /** Last decision, for diagnostics. */
  readonly lastDecision: FailoverDecision | null;
}

export function createMemoryFailoverService(deps: FailoverDeps): FailoverService {
  const paths = deps.paths ?? claudeMemPaths();
  const now = deps.now ?? (() => Date.now());
  let memory: FailoverMemory = EMPTY_MEMORY;
  let timer: ReturnType<typeof setInterval> | null = null;
  let askedForConsent = false;
  let lastDecision: FailoverDecision | null = null;

  const tick = (): void => {
    try {
      if (!isClaudeMemInstalled(paths)) return;

      const consent = deps.consent();
      if (consent === 'unset') {
        // Ask once per app run. A user who never answers is not nagged on a timer.
        if (!askedForConsent) {
          askedForConsent = true;
          deps.requestConsent();
        }
        return;
      }
      if (consent !== 'allowed') return;

      const settings = readSettings(paths);
      if (!settings) return;

      // First run after consent: home is wherever the user already was.
      let preferred = deps.preferred();
      if (preferred === null) {
        preferred = inferPreferred(settings);
        deps.rememberPreferred(preferred);
      }

      const base = {
        settings,
        health: readHealth(paths),
        cooldowns: readCooldowns(paths),
        preferred,
        memory,
        now: now(),
        env: process.env,
      };
      memory = observe(base);
      const decision = decide({ ...base, memory });
      lastDecision = decision;
      if (decision.kind !== 'switch') return;

      const outcome = writeProvider(decision.to, decision.from, paths);
      if (!outcome.ok) {
        // `changed-underneath` is the user or claude-mem editing at the same
        // moment; their write wins and the next poll re-reads the world.
        if (outcome.reason !== 'changed-underneath') {
          deps.onError('memory: could not switch the claude-mem provider', outcome);
        }
        return;
      }
      // The old provider's cooldown still drives claude-mem's "can't save
      // memories" banner, so clearing it stops the user being warned about an
      // outage that the switch just ended. See `clearCooldownFor`.
      const cleared = clearCooldownFor(decision.from, paths);
      if (!cleared.ok && cleared.reason === 'failed') {
        deps.onError('memory: switched provider but could not clear the stale cooldown', cleared);
      }
      memory = applied(memory, decision, base.now);
      deps.notify({
        from: decision.from,
        to: decision.to,
        returning: decision.returning,
        reason: decision.reason,
      });
    } catch (error) {
      // A broken poll must never take the app's boot or shutdown with it.
      deps.onError('memory: failover poll failed', error);
    }
  };

  return {
    tick,
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, POLL_INTERVAL_MS);
      // Nothing should be held open by this; the app quitting is the stop signal.
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
    get lastDecision() {
      return lastDecision;
    },
  };
}

/** The provider claude-mem is on right now, for Settings and diagnostics. */
export function readCurrentProvider(paths = claudeMemPaths()): MemoryProvider | null {
  const settings = readSettings(paths);
  return settings ? currentProvider(settings) : null;
}
