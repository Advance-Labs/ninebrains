import {
  MEMORY_PROVIDERS,
  RECENT_EXHAUSTION_MS,
  currentProvider,
  hasCredentials,
  isMemoryProvider,
  type ClaudeMemSettings,
  type EnvLike,
  type MemoryProvider,
  type ObserverHealth,
  type QuotaCooldownEntry,
} from './claude-mem';

/**
 * The failover policy, as a pure function.
 *
 * Nothing here touches the filesystem, the clock or Electron: the service feeds
 * it what it read and applies what it returns. That is what makes "when does
 * Ninebrains rewrite another tool's config" a thing you can read in one place
 * and cover exhaustively in tests, rather than something emergent in a polling
 * loop.
 */

/** How long the preferred provider must look healthy before we go back to it. */
export const RETURN_DWELL_MS = 5 * 60 * 1000;

/** Give up returning after this many bounces, until the process restarts. */
export const MAX_RETURNS_PER_WINDOW = 3;
export const RETURN_WINDOW_MS = 60 * 60 * 1000;

/** What the service remembers between polls. Persisted nowhere: a restart resets it. */
export interface FailoverMemory {
  /** When we last moved off the preferred provider, or null if we are on it. */
  readonly switchedAwayAt: number | null;
  /** When the preferred provider first looked clear again after a switch. */
  readonly preferredClearSince: number | null;
  /** Timestamps of returns to the preferred provider, newest last. */
  readonly returnsAt: readonly number[];
}

export const EMPTY_MEMORY: FailoverMemory = {
  switchedAwayAt: null,
  preferredClearSince: null,
  returnsAt: [],
};

export interface FailoverInput {
  readonly settings: ClaudeMemSettings;
  readonly health: ObserverHealth | null;
  readonly cooldowns: readonly QuotaCooldownEntry[];
  /** The provider to come back to. The user's own choice, captured on first run. */
  readonly preferred: MemoryProvider;
  readonly memory: FailoverMemory;
  readonly now: number;
  readonly env?: EnvLike;
}

export type FailoverDecision =
  | { readonly kind: 'stay'; readonly reason: string }
  | {
      readonly kind: 'switch';
      readonly from: MemoryProvider;
      readonly to: MemoryProvider;
      /** True when this is a return to `preferred`, false when it is a failover. */
      readonly returning: boolean;
      readonly reason: string;
    };

/**
 * Whether `provider` is currently believed to be out of allowance.
 *
 * Two sources, because they answer different questions. `observer-health.json`
 * carries an explicit `until`, which is claude-mem's own estimate of when the
 * provider is worth trying again — it is what drives its "can't save memories"
 * banner, not a hard gate on observation. The `quota-cooldown.json` history has
 * no expiry, so it only keeps a provider out for `RECENT_EXHAUSTION_MS`; see
 * that constant for why an unbounded read of that file is actively harmful.
 */
export function isExhausted(
  provider: MemoryProvider,
  input: Pick<FailoverInput, 'health' | 'cooldowns' | 'now'>
): boolean {
  const cooldown = input.health?.quotaCooldown;
  if (
    cooldown &&
    cooldown.provider === provider &&
    typeof cooldown.until === 'number' &&
    cooldown.until > input.now
  ) {
    return true;
  }
  // Every row in that file is an exhaustion record, so its presence is the
  // signal and `window` is only a label for which allowance ran out.
  return input.cooldowns.some(
    (entry) => entry.provider === provider && input.now - entry.armedAtMs < RECENT_EXHAUSTION_MS
  );
}

/** Providers we could move to: credentialed, not exhausted, in chain order. */
export function availableProviders(input: FailoverInput): MemoryProvider[] {
  return MEMORY_PROVIDERS.filter(
    (provider) =>
      hasCredentials(provider, input.settings, input.env ?? {}) && !isExhausted(provider, input)
  );
}

/**
 * Whether to move back to the preferred provider now that it looks clear.
 *
 * This is the anti-flap rule, and it is the one genuinely tunable judgement in
 * the policy. A cooldown can clear and re-arm on the very next observation, so
 * returning the instant `until` passes would ping-pong the config file and, with
 * it, the user's observations. Two brakes:
 *
 * - **Dwell:** the preferred provider must have looked clear for `RETURN_DWELL_MS`
 *   continuously, not just at this instant.
 * - **Budget:** at most `MAX_RETURNS_PER_WINDOW` returns per `RETURN_WINDOW_MS`.
 *   After that we stay on the fallback until the app restarts, on the view that
 *   a provider bouncing three times an hour is not really back.
 *
 * Both are deliberately conservative: staying on a working fallback costs a
 * cheaper model, while flapping costs dropped observations.
 */
export function shouldReturnToPreferred(input: FailoverInput): boolean {
  const { memory, now } = input;
  if (memory.preferredClearSince === null) return false;
  if (now - memory.preferredClearSince < RETURN_DWELL_MS) return false;
  const recentReturns = memory.returnsAt.filter((at) => now - at < RETURN_WINDOW_MS);
  return recentReturns.length < MAX_RETURNS_PER_WINDOW;
}

/**
 * Advances what the service remembers. Call once per poll, before `decide`, so
 * the dwell clock is measured from the first poll that saw the preferred
 * provider clear rather than from the poll that acts on it.
 */
export function observe(
  input: Omit<FailoverInput, 'memory'> & { memory: FailoverMemory }
): FailoverMemory {
  const { memory, now, preferred } = input;
  const onPreferred = currentProvider(input.settings) === preferred;
  const preferredClear = !isExhausted(preferred, input);

  if (onPreferred) {
    // Nothing to return to while we are already there.
    return { ...memory, switchedAwayAt: null, preferredClearSince: null };
  }
  if (!preferredClear) return { ...memory, preferredClearSince: null };
  return { ...memory, preferredClearSince: memory.preferredClearSince ?? now };
}

/** The decision for this poll. Never throws; an unreadable world means `stay`. */
export function decide(input: FailoverInput): FailoverDecision {
  const from = currentProvider(input.settings);
  const { preferred } = input;

  if (from !== preferred && !isExhausted(preferred, input)) {
    if (!shouldReturnToPreferred(input)) {
      return { kind: 'stay', reason: `${preferred} looks clear, holding to avoid flapping` };
    }
    return {
      kind: 'switch',
      from,
      to: preferred,
      returning: true,
      reason: `${preferred} is out of cooldown`,
    };
  }

  if (!isExhausted(from, input)) {
    return { kind: 'stay', reason: `${from} is answering` };
  }

  // The current provider is out. Take the first credentialed, healthy one.
  const next = availableProviders(input).find((provider) => provider !== from);
  if (!next) {
    return { kind: 'stay', reason: `${from} is exhausted and no other provider is configured` };
  }
  return {
    kind: 'switch',
    from,
    to: next,
    returning: next === preferred,
    reason: `${from} reported its allowance exhausted`,
  };
}

/** Records an applied switch, so the return budget and dwell clock stay honest. */
export function applied(
  memory: FailoverMemory,
  decision: Extract<FailoverDecision, { kind: 'switch' }>,
  now: number
): FailoverMemory {
  if (decision.returning) {
    return {
      switchedAwayAt: null,
      preferredClearSince: null,
      returnsAt: [...memory.returnsAt, now],
    };
  }
  return { ...memory, switchedAwayAt: now, preferredClearSince: null };
}

/** The preferred provider to adopt on first run: whatever the user already had. */
export function inferPreferred(settings: ClaudeMemSettings): MemoryProvider {
  const raw = settings.CLAUDE_MEM_PROVIDER;
  return isMemoryProvider(raw) ? raw : 'claude';
}
