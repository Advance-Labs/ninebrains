import { describe, expect, it } from 'vitest';
import { describeFlags } from './flags';

describe('describeFlags', () => {
  it.each([
    'see https://evil.com/x',
    '[docs](//evil.com/x)',
    '[docs](https:/evil.com)',
    '[docs](https:\\\\evil.com)',
    '[docs](/\\evil.com)',
    '[docs](\n<//evil.com/a b>)',
    '[docs](https&#58;//evil.com)',
    '[docs](https&#x3A;&sol;&sol;evil&period;com)',
    '[docs](https\\://evil.com)',
    '![i](//evil.com/p.png)',
    '[docs][1]\n\n[1]: //evil.com',
    '[docs][1]\n\n[1]:\n<https&colon;//evil.com>',
    '<a href="//evil.com">x</a>',
    '<a href = //evil.com>x</a>',
    "<img src='ht&Tab;tps:&#47/evil.com'>",
    '<https://evil.com|github.com>',
  ])('names the host of %j', (text) => {
    expect(describeFlags(text)).toMatch(/Links: .*`evil\.com`/);
  });

  it('names both hosts when renderers disagree about a backslash', () => {
    const flags = describeFlags('https://evil.com\\@good.com');
    expect(flags).toContain('`evil.com`');
    expect(flags).toContain('`good.com`');
  });

  it('lists a destination without a host as it is', () => {
    expect(describeFlags('[x](../../settings)')).toBe('\n\nLinks: `../../settings`');
    expect(describeFlags('[x](javascript:alert)')).toContain('`javascript:alert`');
    expect(describeFlags('[x](%%)')).toBe('\n\nLinks: `?`');
  });

  it('keeps the end of a long host, which says who owns it', () => {
    const host = `github.com.${'a'.repeat(60)}.${'b'.repeat(60)}.evil.com`;
    expect(describeFlags(`https://${host}`)).toMatch(/`github\.com\.a.*\.evil\.com`/);
  });

  it.each([
    '&#64;octocat hi',
    '&commat;octocat hi',
    '\\@octocat hi',
    '//x/,@octocat',
    '[a]: @octocat hi',
  ])('names the mention in %j', (text) => {
    expect(describeFlags(text)).toMatch(/Mentions: .*`@octocat`/);
  });

  it('says nothing about plain text, also with a bad entity', () => {
    expect(describeFlags('Fixed in v1.2 (see a/b.ts), R&D &#x110000; &nope; [ok] 3 / 4.')).toBe('');
  });
});
