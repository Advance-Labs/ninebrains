import { describe, expect, it } from 'vitest';
import {
  factoryBudgetsSchema,
  factoryHostSettingsSchema,
  factoryIntakeSettingsSchema,
  factoryPauseSchema,
} from './factory-budgets';

const roundTrip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

describe('factory settings schemas', () => {
  it('fills budget defaults and round-trips', () => {
    const budgets = factoryBudgetsSchema.parse({});
    expect(budgets).toEqual({
      maxConcurrentFactoryJobs: 1,
      maxOpenFactoryPrs: 3,
      maxUsdPerDay: 25,
      notifyAttendedAwaitingInput: true,
    });
    expect(factoryBudgetsSchema.parse(roundTrip(budgets))).toEqual(budgets);
    expect(factoryBudgetsSchema.safeParse({ maxUsdPerDay: -1 }).success).toBe(false);
  });

  it('refuses bot logins as maintainers', () => {
    const settings = { repos: ['o/r'], githubMaintainers: { 'o/r': ['someone'] } };
    expect(factoryIntakeSettingsSchema.parse(roundTrip(settings))).toEqual(settings);
    for (const login of ['nb-bot', 'NB-Bot', 'sentinel[bot]']) {
      const bad = { repos: ['o/r'], githubMaintainers: { 'o/r': [login] } };
      expect(factoryIntakeSettingsSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts only a tailnet https origin as the gateway URL', () => {
    const parse = (gatewayUrl: string | null) =>
      factoryHostSettingsSchema.safeParse({ gatewayUrl }).success;
    expect(parse(null)).toBe(true);
    expect(parse('https://host.tail1234.ts.net')).toBe(true);
    expect(parse('http://host.tail1234.ts.net')).toBe(false);
    expect(parse('https://host.tail1234.ts.net.example.com')).toBe(false);
    expect(parse('https://example.com/?.ts.net')).toBe(false);
  });

  it('round-trips the pause record', () => {
    const pause = { paused: true, reason: 'base red', at: 1, source: 'budget' as const };
    expect(factoryPauseSchema.parse(roundTrip(pause))).toEqual(pause);
  });
});
