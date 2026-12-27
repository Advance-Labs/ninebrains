import type { Escalation } from '@emdash/core/runtimes/factory/api';
import { describe, expect, it } from 'vitest';
import { flagText, outcome, reveal } from './text';

describe('reveal', () => {
  it('shows characters that hide or reorder text as codes', () => {
    expect(reveal('rm\u202e txt\u200b\u0007')).toBe('rm\\u{202e} txt\\u{200b}\\u{7}');
    expect(reveal('a\u3164b\u2028c')).toBe('a\\u{3164}b\\u{2028}c');
  });

  it('keeps lines, tabs and ordinary text', () => {
    expect(reveal('one\r\n\ttwo \u00e9 \u65e5')).toBe('one\n\ttwo \u00e9 \u65e5');
  });
});

describe('flagText', () => {
  const flags = (text: string) =>
    flagText(text)
      .filter((part) => part.flag)
      .map((part) => [part.flag, part.text]);

  it('finds links and mentions, and loses nothing', () => {
    const text =
      'Hi @sam/team, see https://a.example/x and <!channel> <@U1> javascript:x() www.b.co';
    expect(flags(text)).toEqual([
      ['mention', '@sam/team'],
      ['link', 'https://a.example/x'],
      ['mention', '<!channel>'],
      ['mention', '<@U1>'],
      ['link', 'javascript:x()'],
      ['link', 'www.b.co'],
    ]);
    expect(
      flagText(text)
        .map((part) => part.text)
        .join('')
    ).toBe(text);
  });

  it('leaves plain text alone', () => {
    expect(flags('Note: fixed in v1.2, thanks')).toEqual([]);
  });
});

describe('outcome', () => {
  const answer = (role: 'phone' | 'desktop', deviceId: string) => ({
    choiceId: 'deny',
    at: 0,
    proof: null,
    role,
    deviceId,
  });
  const at = (over: Partial<Escalation>) =>
    outcome(
      { state: 'open', producer: 'desktop', revision: 0, answer: null, ...over } as Escalation,
      'me',
      0
    );

  it.each<[Partial<Escalation>, string | null]>([
    [{}, null],
    [{ revision: 1 }, 'Changed before it applied. Read it again.'],
    [{ state: 'answered', answer: answer('phone', 'me') }, 'Recorded, waiting for the desktop'],
    [
      { state: 'answered', producer: 'monitor', answer: answer('phone', 'me') },
      'Recorded, waiting for the host',
    ],
    [{ state: 'answered', answer: answer('desktop', 'mac') }, 'Answered on the Mac'],
    [{ state: 'applied', answer: answer('phone', 'other') }, 'Answered on another phone'],
    [{ state: 'applied', answer: answer('phone', 'me') }, 'Applied'],
    [{ state: 'stale', answer: answer('phone', 'me') }, 'Changed before it applied'],
    [{ state: 'expired', answer: answer('phone', 'me') }, 'Expired before it reached the desktop'],
    [{ state: 'expired' }, 'Expired without an answer'],
    [{ state: 'retracted', retractReason: 'resolved' }, 'No longer needed'],
    [{ state: 'retracted', retractReason: 'producer_gone' }, 'Withdrawn: the desktop is gone'],
  ])('%o: %s', (over, text) => expect(at(over)).toBe(text));

  it('says nothing about an open request this phone never answered', () => {
    const e = { state: 'open', revision: 3, answer: null } as Escalation;
    expect(outcome(e, 'me', undefined)).toBeNull();
  });
});
