import { describe, expect, it } from 'vitest';
import { monthlyWorstCaseUsd, toDraft, toIntakeSettings, type RepoDraft } from './intake-draft';

const row = (repo: string, maintainers: string, saved = false): RepoDraft => ({
  repo,
  maintainers,
  saved,
});

describe('factory intake draft', () => {
  it('leaves a new repository without maintainers unlisted, so main prefills its admins', () => {
    expect(toIntakeSettings([row(' o/new ', '  ')])).toEqual({
      ok: true,
      settings: { repos: ['o/new'], githubMaintainers: {} },
    });
  });

  it('keeps a saved repository that was emptied as an empty list, not a prefill', () => {
    expect(toIntakeSettings([row('o/r', '', true), row('o/two', 'ann, bo\ncy')])).toEqual({
      ok: true,
      settings: {
        repos: ['o/r', 'o/two'],
        githubMaintainers: { 'o/r': [], 'o/two': ['ann', 'bo', 'cy'] },
      },
    });
  });

  it.each(['nb-bot', 'sentinel[bot]'])('refuses the bot login %s', (login) => {
    expect(toIntakeSettings([row('o/r', `ann ${login}`)])).toMatchObject({
      ok: false,
      error: expect.stringContaining('Bot accounts'),
    });
  });

  it('refuses a repository that is not owner/name, or listed twice', () => {
    expect(toIntakeSettings([row('just-a-name', '')]).ok).toBe(false);
    expect(toIntakeSettings([row('o/r', ''), row('O/R', '')]).ok).toBe(false);
  });

  it('round-trips the stored settings', () => {
    const settings = { repos: ['o/r'], githubMaintainers: { 'o/r': ['ann'] } };
    expect(toIntakeSettings(toDraft(settings))).toEqual({ ok: true, settings });
  });

  it('puts the month at 31 days of the daily cap', () => {
    expect(monthlyWorstCaseUsd(25)).toBe(775);
  });
});
