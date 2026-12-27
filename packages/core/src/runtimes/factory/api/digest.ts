/** One digest line per subject (P-04). Browser-safe: the host groups, the desktop and phone fold. */
import type { DigestItem } from './events';

/** Includes the "N more" line. */
export const DIGEST_LINES = 15;

const isWaiting = ({ kind }: DigestItem) => kind === 'draft' || kind === 'proposal';
const rank = (line: DigestItem) => (line.pinned ? 0 : isWaiting(line) ? 1 : 2);

/** Pinned lines, then drafts and proposals, then the rest, each newest first. */
export function groupDigest(items: readonly DigestItem[]): DigestItem[] {
  const lines = new Map<string, DigestItem>();
  for (const item of items) {
    const known = lines.get(item.subjectKey);
    if (!known) {
      lines.set(item.subjectKey, item);
      continue;
    }
    // A later event on the thread must not hide a draft or proposal that waits for an answer.
    const shown = isWaiting(known) && !isWaiting(item) ? known : item;
    const pinned = known.pinned || item.pinned;
    lines.set(item.subjectKey, {
      ...shown,
      at: Math.max(known.at, item.at),
      count: known.count + item.count,
      ...(pinned && { pinned }),
    });
  }
  return [...lines.values()].sort((a, b) => rank(a) - rank(b) || b.at - a.at);
}

/** What a client shows before "N more" is opened. */
export function foldDigest(
  lines: readonly DigestItem[],
  max = DIGEST_LINES
): { shown: DigestItem[]; more: number } {
  const shown = lines.length > max ? lines.slice(0, max - 1) : [...lines];
  return { shown, more: lines.length - shown.length };
}
