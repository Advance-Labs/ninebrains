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

describe('threat model: phone gateway, pairing and push', () => {
  const phone = doc.split('## 10. Phone gateway, pairing and push')[1] ?? '';

  it('has requirements SEC-50, SEC-51 and SEC-52', () => {
    for (const id of [50, 51, 52]) assert.match(phone, new RegExp(`^- \\*\\*SEC-${id} `, 'm'));
  });

  it('gives every P row a requirement and the test that will prove it', () => {
    for (const id of range('P', 16)) {
      const rows = phone.split('\n').filter((line) => line.startsWith(`| ${id} |`));
      assert.equal(rows.length, 1, `${id}: ${rows.length} rows`);
      const [requirement, proof] = rows[0].split('|').slice(-3, -1);
      assert.match(requirement, /SEC-5[012]/, `${id}: ${requirement}`);
      assert.match(proof.trim(), /^(Open|Test|Partial|Accepted)\b.*"[^"]+"/, `${id}: ${proof}`);
    }
  });

  it('records both SEC-51 residual risks', () => {
    assert.match(phone, /SEC-51, residual risk 1\./);
    assert.match(phone, /SEC-51, residual risk 2\..*Pairing assumes the host is not compromised/s);
  });
});

describe('threat model: external text and monitor identities', () => {
  const monitor = doc.split('## 11. External text and monitor identities')[1] ?? '';

  it('has requirements SEC-53 and SEC-54', () => {
    for (const id of [53, 54]) assert.match(monitor, new RegExp(`^- \\*\\*SEC-${id} `, 'm'));
  });

  it('gives every X row a requirement and a proof or owner', () => {
    for (const id of range('X', 12)) {
      const rows = monitor.split('\n').filter((line) => line.startsWith(`| ${id} |`));
      assert.equal(rows.length, 1, `${id}: ${rows.length} rows`);
      const [requirement, proof] = rows[0].split('|').slice(-3, -1);
      assert.match(requirement, /SEC-5[34]/, `${id}: ${requirement}`);
      assert.match(proof.trim(), /^(Open|Test|Partial|Accepted)\b/, `${id}: ${proof}`);
    }
  });

  it('gives the Sentinel App every permission the GitHub source mints with', () => {
    const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const source = read('packages/core/src/runtimes/factory/node/monitor/github.ts');
    const minted = /const READ = \{(.*?)\}/s.exec(source)?.[1] ?? '';
    const names = [...minted.matchAll(/(\w+): 'read'/g)].map(([, name]) => name.replace('_', ' '));
    assert.equal(names.length, 4);
    const checklist = read('agents/plans/software-factory/03-lucas-checklist.md');
    const places = {
      'SEC-54': /^- \*\*SEC-54 .*?(?=^- \*\*|^#)/ms.exec(monitor)?.[0],
      'checklist table': /^\| \*\*Ninebrains Sentinel\*\* App.*$/m.exec(checklist)?.[0],
      'checklist U-4': /Create GitHub App \*\*Ninebrains Sentinel\*\*.*?no Contents/s.exec(
        checklist
      )?.[0],
    };
    for (const [place, text] of Object.entries(places)) {
      for (const name of names)
        assert.match(text ?? '', new RegExp(name, 'i'), `${place}: ${name}`);
    }
  });
});
