// Run: node --test tooling/scripts/threat-model.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const doc = readFileSync(new URL('../../docs/THREAT-MODEL.md', import.meta.url), 'utf8');
const section = doc.split('## 9. Merge, landing and operator credentials')[1] ?? '';
const range = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

describe('threat model: merge, landing and operator credentials', () => {
  it('states that the main ruleset is the only enforced merge control in v1', () => {
    assert.match(section, /In v1 the `main` ruleset is the only enforced merge control/);
  });

  it('gives every G and C row one row that names a test or an owner', () => {
    for (const id of [...range('G', 12), ...range('C', 21)]) {
      const rows = section.split('\n').filter((line) => line.startsWith(`| ${id} |`));
      assert.equal(rows.length, 1, `${id}: ${rows.length} rows`);
      const proof = rows[0].split('|').at(-2).trim();
      assert.match(proof, /^(Test|Partial|Open|Accepted)\b/, `${id}: ${proof}`);
    }
  });

  it('cites only test files that exist', () => {
    const cited = [...section.matchAll(/`((?:apps|packages|tooling)\/[^`]+\.test\.\w+)`/g)];
    assert.ok(cited.length > 0);
    for (const [, path] of cited) {
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
    }
  });

  it('has requirements SEC-48, SEC-49 and SEC-55', () => {
    for (const id of [48, 49, 55]) assert.match(section, new RegExp(`^- \\*\\*SEC-${id} `, 'm'));
  });

  it('keeps SEC numbering contiguous, counting reserved numbers', () => {
    // A reserved bullet names two or more numbers: "SEC-50 to SEC-52", "SEC-53 and SEC-54".
    const defined = [...doc.matchAll(/^- \*\*SEC-(\d+)(?: (?:to|and) SEC-(\d+))?/gm)].flatMap(
      ([, from, to = from]) => range('', to - from + 1).map((n) => Number(from) + Number(n) - 1)
    );
    const numbers = [...new Set(defined)].sort((a, b) => a - b);
    assert.deepEqual(numbers, range('', numbers.at(-1)).map(Number));
  });
});
