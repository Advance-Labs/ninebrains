/** The GitHub trust rule (J-03, R1-5, R2-16). Pure. */
import { createHash } from 'node:crypto';
import type { IssueHistory } from '@emdash/plugins/issues';
import { LIMITS, type JobSource } from '@ninebrains/brain-core';

export const TRUST_LABEL = 'factory:ready';

/** Logins that never count, whatever the maintainer list says. Bot actors arrive as null. */
export const isBotLogin = (login: string): boolean => /^(nb-bot|ghost)$|\[bot\]$/i.test(login);

/** sha256 of the canonical JSON `{title, body}` (keys sorted). */
export const contentHash = (content: { title: string; body: string }): string =>
  createHash('sha256')
    .update(JSON.stringify({ body: content.body, title: content.title }))
    .digest('hex');

/** The job's title and body: the issue's title, its body in a code fence, and the link. */
export function jobContent(issue: { title: string; body: string; url: string }) {
  const title = issue.title.slice(0, LIMITS.titleChars).trim() || issue.url;
  // Each fence outgrows the longest run in the body, so runs are capped to keep them small.
  // The rest of the 4096 is room for the fences, the title and the link.
  const body = Buffer.from(issue.body.replace(/`{17,}/g, '`'.repeat(16)))
    .subarray(0, LIMITS.bodyBytes - 4096)
    .toString();
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return { title, body: `${title}\n\n${fence}\n${body}\n${fence}\n\n${issue.url}` };
}

/**
 * The trust this issue has now, or null. Either the newest `factory:ready` label is a
 * maintainer's and every edit since it is too, or the user started exactly this content
 * (`trustedLabelAt: null`).
 */
export function trustOf(
  issue: IssueHistory,
  isMaintainer: (login: string | null) => boolean,
  current: JobSource | undefined
): { trustedLabelAt: number | null; trustedContentHash: string } | null {
  const hash = contentHash(issue);
  const label = issue.labels
    .filter((event) => event.label.toLowerCase() === TRUST_LABEL)
    .sort((a, b) => a.at - b.at)
    .at(-1);
  if (
    label &&
    issue.complete &&
    isMaintainer(label.actor) &&
    issue.edits.every((edit) => edit.at < label.at || isMaintainer(edit.actor))
  ) {
    return { trustedLabelAt: label.at, trustedContentHash: hash };
  }
  const started = current?.trusted && current.trustedLabelAt === null;
  return started && current.trustedContentHash === hash
    ? { trustedLabelAt: null, trustedContentHash: hash }
    : null;
}
