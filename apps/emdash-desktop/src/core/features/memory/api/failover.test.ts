import { describe, expect, it } from 'vitest';
import { RECENT_EXHAUSTION_MS, type ClaudeMemSettings } from './claude-mem';
import {
  EMPTY_MEMORY,
  MAX_RETURNS_PER_WINDOW,
  RETURN_DWELL_MS,
  applied,
  availableProviders,
  decide,
  isExhausted,
  observe,
  type FailoverInput,
  type FailoverMemory,
} from './failover';

const NOW = 1_800_000_000_000;

const settingsWith = (over: Partial<ClaudeMemSettings> = {}): ClaudeMemSettings => ({
  CLAUDE_MEM_PROVIDER: 'claude',
  CLAUDE_MEM_GEMINI_API_KEY: 'gem-key',
  CLAUDE_MEM_OPENROUTER_API_KEY: 'or-key',
  ...over,
});

const input = (over: Partial<FailoverInput> = {}): FailoverInput => ({
  settings: settingsWith(),
  health: null,
  cooldowns: [],
  preferred: 'claude',
  memory: EMPTY_MEMORY,
  now: NOW,
  env: {},
  ...over,
});

/** The health file as claude-mem writes it when a provider refuses on allowance. */
const exhausted = (provider: string, untilOffsetMs: number) => ({
  consecutiveFailures: 8,
  lastErrorKind: 'quota_exhausted',
  lastErrorProvider: provider,
  quotaCooldown: { active: true, provider, until: NOW + untilOffsetMs, window: 'seven_day' },
});

describe('isExhausted', () => {
  it('uses the health file until, the way claude-mem does', () => {
    expect(
      isExhausted('claude', { health: exhausted('claude', 60_000), cooldowns: [], now: NOW })
    ).toBe(true);
    // until has passed: claude-mem's own check is `until > now`, so this is clear.
    expect(
      isExhausted('claude', { health: exhausted('claude', -1), cooldowns: [], now: NOW })
    ).toBe(false);
  });

  it('honours a recent entry in the cooldown history', () => {
    const cooldowns = [{ provider: 'gemini', window: 'quota_exhausted', armedAtMs: NOW - 60_000 }];
    expect(isExhausted('gemini', { health: null, cooldowns, now: NOW })).toBe(true);
  });

  it('REGRESSION: a stale history entry stops counting', () => {
    // The entry that started this feature: armed 2026-09-22 because a retired
    // model (a 404) was misclassified as a quota error. Left unbounded it keeps
    // a perfectly healthy provider off the chain forever.
    const cooldowns = [
      {
        provider: 'gemini',
        window: 'quota_exhausted',
        armedAtMs: NOW - RECENT_EXHAUSTION_MS - 1,
      },
    ];
    expect(isExhausted('gemini', { health: null, cooldowns, now: NOW })).toBe(false);
  });
});

describe('availableProviders', () => {
  it('is the chain order, credentialed and healthy only', () => {
    expect(availableProviders(input())).toEqual(['claude', 'gemini', 'openrouter']);
  });

  it('drops a provider with no key', () => {
    const settings = settingsWith({ CLAUDE_MEM_GEMINI_API_KEY: '  ' });
    expect(availableProviders(input({ settings }))).toEqual(['claude', 'openrouter']);
  });

  it('accepts a Gemini key from the environment, as claude-mem does', () => {
    const settings = settingsWith({ CLAUDE_MEM_GEMINI_API_KEY: '' });
    const env = { GEMINI_API_KEY: 'from-env' };
    expect(availableProviders(input({ settings, env }))).toContain('gemini');
  });

  it('never needs a key for claude, which logs in through its own CLI', () => {
    const settings = settingsWith({
      CLAUDE_MEM_GEMINI_API_KEY: '',
      CLAUDE_MEM_OPENROUTER_API_KEY: '',
    });
    expect(availableProviders(input({ settings }))).toEqual(['claude']);
  });
});

describe('decide: failing over', () => {
  it('stays put while the current provider answers', () => {
    expect(decide(input())).toMatchObject({ kind: 'stay' });
  });

  it('moves claude -> gemini when claude is exhausted', () => {
    const decision = decide(input({ health: exhausted('claude', 30 * 60_000) }));
    expect(decision).toMatchObject({
      kind: 'switch',
      from: 'claude',
      to: 'gemini',
      returning: false,
    });
  });

  it('skips gemini to openrouter when both claude and gemini are out', () => {
    const decision = decide(
      input({
        health: exhausted('claude', 30 * 60_000),
        cooldowns: [{ provider: 'gemini', window: 'quota_exhausted', armedAtMs: NOW - 1000 }],
      })
    );
    expect(decision).toMatchObject({ kind: 'switch', to: 'openrouter' });
  });

  it('stays, rather than thrashing, when nothing else is configured', () => {
    const settings = settingsWith({
      CLAUDE_MEM_GEMINI_API_KEY: '',
      CLAUDE_MEM_OPENROUTER_API_KEY: '',
    });
    const decision = decide(input({ settings, health: exhausted('claude', 60_000) }));
    expect(decision).toMatchObject({ kind: 'stay' });
    expect((decision as { reason: string }).reason).toContain('no other provider');
  });
});

describe('decide: returning', () => {
  const onGemini = settingsWith({ CLAUDE_MEM_PROVIDER: 'gemini' });

  it('does not return the instant the cooldown lapses', () => {
    const decision = decide(input({ settings: onGemini, memory: EMPTY_MEMORY }));
    expect(decision).toMatchObject({ kind: 'stay' });
  });

  it('returns once the preferred provider has been clear for the dwell time', () => {
    const memory: FailoverMemory = {
      switchedAwayAt: NOW - RETURN_DWELL_MS * 2,
      preferredClearSince: NOW - RETURN_DWELL_MS - 1,
      returnsAt: [],
    };
    const decision = decide(input({ settings: onGemini, memory }));
    expect(decision).toMatchObject({ kind: 'switch', to: 'claude', returning: true });
  });

  it('stops returning after the budget is spent in one window', () => {
    const memory: FailoverMemory = {
      switchedAwayAt: NOW - RETURN_DWELL_MS * 2,
      preferredClearSince: NOW - RETURN_DWELL_MS - 1,
      returnsAt: Array.from({ length: MAX_RETURNS_PER_WINDOW }, (_, i) => NOW - (i + 1) * 60_000),
    };
    expect(decide(input({ settings: onGemini, memory }))).toMatchObject({ kind: 'stay' });
  });

  it('forgets returns older than the window', () => {
    const memory: FailoverMemory = {
      switchedAwayAt: NOW - RETURN_DWELL_MS * 2,
      preferredClearSince: NOW - RETURN_DWELL_MS - 1,
      returnsAt: Array.from({ length: MAX_RETURNS_PER_WINDOW }, () => NOW - 2 * 60 * 60 * 1000),
    };
    expect(decide(input({ settings: onGemini, memory }))).toMatchObject({ kind: 'switch' });
  });

  it('never returns while the preferred provider is still exhausted', () => {
    const memory: FailoverMemory = {
      switchedAwayAt: NOW - RETURN_DWELL_MS * 2,
      preferredClearSince: NOW - RETURN_DWELL_MS - 1,
      returnsAt: [],
    };
    const decision = decide(
      input({ settings: onGemini, memory, health: exhausted('claude', 60_000) })
    );
    expect(decision).toMatchObject({ kind: 'stay' });
  });
});

describe('observe', () => {
  it('starts the dwell clock on the first poll that sees the preferred provider clear', () => {
    const settings = settingsWith({ CLAUDE_MEM_PROVIDER: 'gemini' });
    const first = observe(input({ settings, memory: EMPTY_MEMORY }));
    expect(first.preferredClearSince).toBe(NOW);
    const later = observe(input({ settings, memory: first, now: NOW + 60_000 }));
    expect(later.preferredClearSince).toBe(NOW);
  });

  it('resets the dwell clock when the preferred provider goes out again', () => {
    const settings = settingsWith({ CLAUDE_MEM_PROVIDER: 'gemini' });
    const clear = observe(input({ settings, memory: EMPTY_MEMORY }));
    const blocked = observe(
      input({ settings, memory: clear, health: exhausted('claude', 60_000) })
    );
    expect(blocked.preferredClearSince).toBeNull();
  });

  it('clears the clock once we are back on the preferred provider', () => {
    const memory: FailoverMemory = {
      switchedAwayAt: NOW - 1000,
      preferredClearSince: NOW - 1000,
      returnsAt: [],
    };
    expect(observe(input({ memory })).preferredClearSince).toBeNull();
  });
});

describe('applied', () => {
  it('spends a return from the budget', () => {
    const next = applied(
      EMPTY_MEMORY,
      { kind: 'switch', from: 'gemini', to: 'claude', returning: true, reason: '' },
      NOW
    );
    expect(next.returnsAt).toEqual([NOW]);
    expect(next.switchedAwayAt).toBeNull();
  });

  it('records a failover without spending the return budget', () => {
    const next = applied(
      EMPTY_MEMORY,
      { kind: 'switch', from: 'claude', to: 'gemini', returning: false, reason: '' },
      NOW
    );
    expect(next.returnsAt).toEqual([]);
    expect(next.switchedAwayAt).toBe(NOW);
  });
});

describe('the full loop', () => {
  it('fails over, holds, then returns exactly once', () => {
    let settings = settingsWith();
    let memory = EMPTY_MEMORY;
    const run = (now: number, health: FailoverInput['health']) => {
      const base = input({ settings, memory, now, health });
      memory = observe(base);
      const decision = decide({ ...base, memory });
      if (decision.kind === 'switch') {
        settings = { ...settings, CLAUDE_MEM_PROVIDER: decision.to };
        memory = applied(memory, decision, now);
      }
      return decision;
    };

    // Claude goes out: move to gemini.
    expect(run(NOW, exhausted('claude', 30 * 60_000))).toMatchObject({ to: 'gemini' });
    // Still out: nothing to do.
    expect(run(NOW + 60_000, exhausted('claude', 30 * 60_000))).toMatchObject({ kind: 'stay' });
    // Clear, but inside the dwell window: hold.
    expect(run(NOW + 31 * 60_000, null)).toMatchObject({ kind: 'stay' });
    // Clear for longer than the dwell: return.
    expect(run(NOW + 40 * 60_000, null)).toMatchObject({ to: 'claude', returning: true });
    // Back home and steady.
    expect(run(NOW + 50 * 60_000, null)).toMatchObject({ kind: 'stay' });
    expect(settings.CLAUDE_MEM_PROVIDER).toBe('claude');
  });
});
