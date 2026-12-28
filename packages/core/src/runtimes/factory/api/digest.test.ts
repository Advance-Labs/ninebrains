import { describe, expect, it } from 'vitest';
import { DIGEST_LINES, foldDigest, groupDigest } from './digest';
import type { DigestItem } from './events';

let n = 0;
const line = (over: Partial<DigestItem>): DigestItem => ({
  id: `d${++n}`,
  at: n,
  source: 'github',
  kind: 'event',
  subjectKey: `github:o/r#${n}`,
  count: 1,
  title: `line ${n}`,
  summary: '',
  quote: null,
  url: null,
  escalationId: null,
  eventId: null,
  ...over,
});

describe('groupDigest', () => {
  it('folds one subject into one line with a count and shows its newest text', () => {
    const grouped = groupDigest([
      line({ subjectKey: 'a', title: 'old' }),
      line({ subjectKey: 'b' }),
      line({ subjectKey: 'a', title: 'new', count: 2 }),
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ subjectKey: 'a', title: 'new', count: 3 });
  });

  it('lists pinned lines, then drafts and proposals, then the rest, newest first', () => {
    const grouped = groupDigest([
      line({ subjectKey: 'review', pinned: true }),
      line({ subjectKey: 'draft', kind: 'draft' }),
      line({ subjectKey: 'proposal', kind: 'proposal' }),
      line({ subjectKey: 'early' }),
      line({ subjectKey: 'late' }),
    ]);
    expect(grouped.map((l) => l.subjectKey)).toEqual([
      'review',
      'proposal',
      'draft',
      'late',
      'early',
    ]);
  });

  it('keeps a draft and a pin visible when a later event lands on the same subject', () => {
    const [only, ...rest] = groupDigest([
      line({ subjectKey: 'a', kind: 'draft', title: 'reply' }),
      line({ subjectKey: 'a', pinned: true }),
      line({ subjectKey: 'a' }),
    ]);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ kind: 'draft', title: 'reply', pinned: true, count: 3 });
  });
});

describe('foldDigest', () => {
  const lines = (count: number) => Array.from({ length: count }, () => line({}));

  it('shows a short digest whole', () => {
    expect(foldDigest(lines(DIGEST_LINES))).toMatchObject({ more: 0 });
  });

  it('keeps room for "N more" within the limit', () => {
    const { shown, more } = foldDigest(lines(40));
    expect(shown.length + 1).toBe(DIGEST_LINES);
    expect(shown.length + more).toBe(40);
  });
});
