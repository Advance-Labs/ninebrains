import { describe, expect, it } from 'vitest';
import { duration, hostLine, pushLine, sourceLine, triageLine } from './text';

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;

it.each([
  [-5, 'now'],
  [59_999, 'now'],
  [MINUTE, '1m'],
  [59 * MINUTE, '59m'],
  [60 * MINUTE, '1h'],
  [24 * 60 * MINUTE, '1d'],
])('duration(%i) is %s', (ms, text) => expect(duration(ms)).toBe(text));

describe('status lines', () => {
  const source = {
    enabled: true,
    paused: false,
    lastPollAt: null,
    lastOkAt: NOW - 5 * MINUTE,
    effectiveIntervalMs: MINUTE,
    error: null,
    capped: false,
  };
  it.each([
    [{}, 'OK, checked 5m ago'],
    [{ enabled: false, error: 'config' as const }, 'Off'],
    [{ error: 'network' as const, paused: true }, 'Network error, last worked 5m ago'],
    [{ error: 'auth_expired' as const, lastOkAt: null }, 'Sign-in expired, last worked never'],
    [{ paused: true }, 'Paused'],
    [{ lastOkAt: null }, 'Not checked yet'],
    [{ capped: true }, 'Hit its limit, digest only'],
  ])('source %o: %s', (over, text) =>
    expect(sourceLine({ ...source, ...over }, NOW).text).toBe(text)
  );

  const triage = {
    runsThisHour: 0,
    usdToday: 0,
    lastOkAt: NOW,
    consecutiveFailures: 0,
    capped: false,
    error: null,
  };
  it('triage', () => {
    expect(triageLine(triage, NOW).text).toBe('OK, ran just now');
    expect(triageLine({ ...triage, error: 'invalid_output' }, NOW).tone).toBe('error');
    expect(triageLine({ ...triage, capped: true }, NOW).tone).toBe('warning');
  });

  const push = {
    activeSubscriptions: 1,
    lastPushOkAt: null,
    consecutiveFailures: 0,
    pushesToday: 2,
    pushesThisWeek: 9,
  };
  it('push', () => {
    expect(pushLine(push).text).toBe('OK, 2 today, 9 this week');
    expect(pushLine({ ...push, consecutiveFailures: 3 }).text).toBe('The last 3 failed to send');
    expect(pushLine({ ...push, activeSubscriptions: 0 }).tone).toBe('error');
  });

  it('host', () => {
    const host = { version: '1.2.3', rebootRequiredSince: null } as Parameters<typeof hostLine>[0];
    expect(hostLine(host, NOW).text).toBe('Version 1.2.3');
    expect(hostLine({ ...host, rebootRequiredSince: NOW }, NOW).text).toBe('Reboot required');
  });
});
