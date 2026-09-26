import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProvider } from '../api/claude-mem';
import { RETURN_DWELL_MS } from '../api/failover';
import { claudeMemPaths } from './claude-mem-store';
import {
  createMemoryFailoverService,
  readCurrentProvider,
  type FailoverDeps,
  type FailoverEvent,
} from './failover-service';

const NOW = 1_800_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function harness(options: { installed?: boolean; consent?: FailoverDeps['consent'] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'memory-failover-'));
  dirs.push(dir);
  const paths = claudeMemPaths({ CLAUDE_MEM_DATA_DIR: dir } as NodeJS.ProcessEnv);

  if (options.installed !== false) {
    writeFileSync(
      paths.settings,
      JSON.stringify(
        {
          CLAUDE_MEM_PROVIDER: 'claude',
          CLAUDE_MEM_GEMINI_API_KEY: 'gem',
          CLAUDE_MEM_OPENROUTER_API_KEY: 'or',
        },
        null,
        2
      )
    );
  }

  let clock = NOW;
  let preferred: MemoryProvider | null = null;
  const notices: FailoverEvent[] = [];
  const errors: string[] = [];
  const consentRequests = { count: 0 };
  let consent: 'unset' | 'allowed' | 'denied' = 'allowed';

  const service = createMemoryFailoverService({
    consent: options.consent ?? (() => consent),
    preferred: () => preferred,
    rememberPreferred: (p) => {
      preferred = p;
    },
    requestConsent: () => {
      consentRequests.count++;
    },
    notify: (event) => notices.push(event),
    onError: (context) => errors.push(context),
    paths,
    now: () => clock,
  });

  return {
    paths,
    service,
    notices,
    errors,
    consentRequests,
    advance: (ms: number) => {
      clock += ms;
    },
    setConsent: (value: typeof consent) => {
      consent = value;
    },
    preferredNow: () => preferred,
    exhaust: (provider: string, untilOffsetMs: number) =>
      writeFileSync(
        paths.health,
        JSON.stringify({
          lastErrorKind: 'quota_exhausted',
          lastErrorProvider: provider,
          quotaCooldown: {
            active: true,
            provider,
            until: clock + untilOffsetMs,
            window: 'seven_day',
          },
        })
      ),
    clearHealth: () => writeFileSync(paths.health, JSON.stringify({ quotaCooldown: null })),
    provider: () => readCurrentProvider(paths),
  };
}

describe('the failover service', () => {
  it('does nothing at all when claude-mem is not installed', () => {
    const h = harness({ installed: false });
    h.service.tick();
    expect(h.consentRequests.count).toBe(0);
    expect(h.notices).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('asks for consent once, then stops asking', () => {
    const h = harness();
    h.setConsent('unset');
    h.service.tick();
    h.service.tick();
    h.service.tick();
    expect(h.consentRequests.count).toBe(1);
  });

  it('writes nothing while consent is unset', () => {
    const h = harness();
    h.setConsent('unset');
    h.exhaust('claude', 60_000);
    h.service.tick();
    expect(h.provider()).toBe('claude');
  });

  it('writes nothing when consent is denied, and does not ask again', () => {
    const h = harness();
    h.setConsent('denied');
    h.exhaust('claude', 60_000);
    h.service.tick();
    expect(h.provider()).toBe('claude');
    expect(h.consentRequests.count).toBe(0);
  });

  it('adopts the provider the user already had as home', () => {
    const h = harness();
    h.service.tick();
    expect(h.preferredNow()).toBe('claude');
  });

  it('fails over when the provider reports its allowance exhausted', () => {
    const h = harness();
    h.exhaust('claude', 30 * 60_000);
    h.service.tick();
    expect(h.provider()).toBe('gemini');
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatchObject({ from: 'claude', to: 'gemini', returning: false });
  });

  it('comes back once the preferred provider has been clear for the dwell time', () => {
    const h = harness();
    h.exhaust('claude', 30 * 60_000);
    h.service.tick();
    expect(h.provider()).toBe('gemini');

    h.advance(31 * 60_000);
    h.clearHealth();
    h.service.tick(); // starts the dwell clock; too early to move
    expect(h.provider()).toBe('gemini');

    h.advance(RETURN_DWELL_MS + 1_000);
    h.service.tick();
    expect(h.provider()).toBe('claude');
    expect(h.notices.at(-1)).toMatchObject({ to: 'claude', returning: true });
  });

  it('leaves the file alone when the user changed the provider underneath', () => {
    const h = harness();
    h.exhaust('claude', 60_000);
    // The user picks openrouter by hand between the read and the write.
    const settings = JSON.parse(readFileSync(h.paths.settings, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      h.paths.settings,
      JSON.stringify({ ...settings, CLAUDE_MEM_PROVIDER: 'openrouter' }, null, 2)
    );
    h.service.tick();
    expect(h.provider()).toBe('openrouter');
    expect(h.errors).toEqual([]);
  });

  it('survives a corrupt health file without switching or throwing', () => {
    const h = harness();
    writeFileSync(h.paths.health, 'not json');
    expect(() => h.service.tick()).not.toThrow();
    expect(h.provider()).toBe('claude');
    expect(h.errors).toEqual([]);
  });

  it('start() polls immediately and stop() is idempotent', () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.exhaust('claude', 60_000);
      h.service.start();
      expect(h.provider()).toBe('gemini');
      h.service.stop();
      h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the cooldown behind the "can\'t save memories" banner', () => {
  it('clears the old provider cooldown on a switch, so the warning stops', () => {
    const h = harness();
    h.exhaust('claude', 30 * 60_000);
    h.service.tick();

    expect(h.provider()).toBe('gemini');
    const health = JSON.parse(readFileSync(h.paths.health, 'utf8')) as Record<string, unknown>;
    // Left set, claude-mem keeps telling the user memory is down even though
    // the new provider is recording.
    expect(health.quotaCooldown).toBeNull();
  });
});
