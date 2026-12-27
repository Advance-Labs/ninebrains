/** Names the links and @-mentions of a draft for its host-written body (SEC-54, X5). */

const MAX_LISTED = 20;
const FLAGGED =
  /<([!@#][^>\n]*)>|(@[\p{L}\p{N}_][\p{L}\p{N}_/-]*)|((?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|javascript|data|tel):|www\.)[^\s<>|()[\]"'`]+)/giu;

/** The host a link really opens, whatever comes before an `@` or looks like ASCII. */
function hostOf(link: string): string {
  try {
    return new URL(/^www\./i.test(link) ? `https://${link}` : link).hostname || link;
  } catch {
    return link;
  }
}

/** The body is markdown, so only characters that cannot leave the code span are kept. */
function list(label: string, found: Set<string>): string {
  if (found.size === 0) return '';
  const items = [...found].slice(0, MAX_LISTED).map((item) => {
    return `\`${item.replace(/[^\p{L}\p{N}_@!#^/.:-]/gu, '').slice(0, 80)}\``;
  });
  const more = found.size > MAX_LISTED ? ` and ${found.size - MAX_LISTED} more` : '';
  return `\n\n${label}: ${items.join(', ')}${more}`;
}

export function describeFlags(text: string): string {
  const links = new Set<string>();
  const mentions = new Set<string>();
  for (const [, slack, mention, link] of text.matchAll(FLAGGED)) {
    if (link) links.add(hostOf(link));
    else mentions.add((slack ?? mention)!);
  }
  return list('Links', links) + list('Mentions', mentions);
}
