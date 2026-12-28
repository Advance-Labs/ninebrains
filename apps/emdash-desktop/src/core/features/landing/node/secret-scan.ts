/**
 * K-02 secret scan (R3-13, F24): everything a factory push publishes is checked for token shapes
 * and for the exact value of any secret main holds. It reports what matched, never the value.
 */

const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['GitHub token', /(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{16,}/],
  ['Stripe live key', /sk_live_[A-Za-z0-9]{10,}/],
  ['API key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['npm token', /npm_[A-Za-z0-9]{20,}/],
  ['Slack token', /(?:xox[abpe]|xapp)-[A-Za-z0-9-]{10,}/],
  ['Linear key', /lin_api_[A-Za-z0-9]{16,}/],
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['private key', /-----BEGIN [A-Z0-9 ]*KEY/],
];

const MIN_HELD_LENGTH = 8;
const SECRET_FIELD = /token|secret|password|passphrase|key|nonce/i;

/** A stored secret may be a JSON blob; its secret-named fields are secrets of their own. */
function literals(stored: string): string[] {
  const found = [stored.trim()];
  const walk = (value: unknown, secretField: boolean) => {
    if (typeof value === 'string') {
      if (secretField) found.push(value);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        walk(child, secretField || SECRET_FIELD.test(key));
      }
    }
  };
  try {
    walk(JSON.parse(stored), false);
  } catch {
    // A plain string.
  }
  return found.filter((literal) => literal.length >= MIN_HELD_LENGTH);
}

/** `texts` are latin1 views of the bytes, so a UTF-8 secret is compared byte for byte. */
export function findSecret(texts: readonly string[], held: readonly string[]): string | null {
  const needles = held.flatMap(literals).map((s) => Buffer.from(s, 'utf8').toString('latin1'));
  for (const text of texts) {
    // Without the diff's line prefixes too, so a multi-line secret still matches.
    for (const view of [text, text.replace(/^[+ -]/gm, '')]) {
      for (const [name, pattern] of PATTERNS) if (pattern.test(view)) return `a ${name}`;
      if (needles.some((needle) => view.includes(needle))) return 'a secret the app holds';
    }
  }
  return null;
}
