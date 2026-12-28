/**
 * Names the links and @-mentions of a draft for its host-written body (SEC-54, X5). A model that
 * reads outside text wrote the draft, and GitHub and Linear render it as markdown, so the text is
 * read twice: as it is, and with entities and backslash escapes decoded. Too many names is fine, a
 * missing one is not.
 */

const MAX_LISTED = 20;
const MAX_LENGTH = 80;

const MENTION = /<([!@#][^>\n]*)>|(@[\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
/** Links by their own shape, protocol-relative ones included. Browsers take `\` for `/`. */
const LINK =
  /(?:[a-z][a-z0-9+.-]*:\/\/|https?:[\\/]*|(?:mailto|javascript|data|tel):|www\.|(?<![\w/\\])[\\/]{2,})[^\s<>|()[\]"'`]+/giu;
/** Whatever a markdown link, image or reference definition, or an HTML attribute, points at. */
const DESTINATION =
  /\](?:\(|:)\s*(<[^>\n]*>|[^\s)]*)|(?:href|src|srcset|cite)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/giu;

/** The named entities that can hide part of a link or mention. */
const ENTITIES: Record<string, string> = {
  Tab: '\t',
  NewLine: '\n',
  excl: '!',
  quot: '"',
  num: '#',
  amp: '&',
  apos: "'",
  lpar: '(',
  rpar: ')',
  period: '.',
  sol: '/',
  colon: ':',
  lt: '<',
  equals: '=',
  gt: '>',
  commat: '@',
  lsqb: '[',
  lbrack: '[',
  bsol: '\\',
  rsqb: ']',
  rbrack: ']',
  lowbar: '_',
};

/** One pass, as a renderer does it. HTML also decodes a number without its semicolon. */
function decode(text: string): string {
  return text.replace(
    /\\([!-/:-@[-`{-~])|&#(?:x([0-9a-f]+)|(\d+));?|&([a-z]+);/gi,
    (all, escaped?: string, hex?: string, decimal?: string, name?: string) => {
      if (escaped) return escaped;
      if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : all;
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
  );
}

/** The host a link really opens, whatever comes before an `@` or looks like ASCII. */
function hostOf(link: string): string {
  const prefix = /^www\./i.test(link) ? 'https://' : /^[\\/]{2}/.test(link) ? 'https:' : '';
  try {
    return new URL(prefix + link).hostname || link;
  } catch {
    return link; // relative, or not a link a parser takes: listed as it is
  }
}

/** The body is markdown, so only characters that cannot leave the code span are kept. */
function list(label: string, found: Set<string>): string {
  if (found.size === 0) return '';
  const items = [...found].slice(0, MAX_LISTED).map((item) => {
    const safe = item.replace(/[^\p{L}\p{N}_@!#^/.:-]/gu, '') || '?';
    // The end of a host says who owns it, so a long one is cut in the middle.
    const half = MAX_LENGTH / 2;
    return `\`${safe.length > MAX_LENGTH ? `${safe.slice(0, half)}…${safe.slice(-half)}` : safe}\``;
  });
  const more = found.size > MAX_LISTED ? ` and ${found.size - MAX_LISTED} more` : '';
  return `\n\n${label}: ${items.join(', ')}${more}`;
}

export function describeFlags(text: string): string {
  const links = new Set<string>();
  const mentions = new Set<string>();
  for (const version of new Set([text, decode(text)])) {
    for (const [, slack, mention] of version.matchAll(MENTION)) mentions.add((slack ?? mention)!);
    for (const [link] of version.matchAll(LINK)) links.add(hostOf(link));
    for (const [, markdown, html] of version.matchAll(DESTINATION)) {
      const target = (markdown ?? html)!.replace(/^[<"']|[>"']$/g, '').trim();
      if (target) links.add(hostOf(target));
    }
  }
  return list('Links', links) + list('Mentions', mentions);
}
