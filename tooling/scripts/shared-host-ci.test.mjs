// Run: node --test tooling/scripts/shared-host-ci.test.mjs
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { it } from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (file) => readFileSync(new URL(file, root), 'utf8').replaceAll('\r\n', '\n');

it('lets no cached desktop test run hide a change in what it skipped', () => {
  const { test } = JSON.parse(read('apps/emdash-desktop/package.json')).nx.targets;
  const inputs = new Set(test.inputs.map((input) => input.env).filter(Boolean));
  const files = globSync('{vitest.config.ts,src/**/*.ts}', {
    cwd: new URL('apps/emdash-desktop/', root),
    // A failed browser test leaves a directory named after its test file in here.
    exclude: ['**/__screenshots__/**'],
  });
  const used = files.flatMap((file) =>
    [...read(`apps/emdash-desktop/${file.replaceAll('\\', '/')}`).matchAll(/EMDASH_TEST_[A-Z_]+/g)].map(
      ([name]) => name
    )
  );

  assert.ok(used.includes('EMDASH_TEST_REQUIRE_SHARED_HOST'));
  for (const name of used) assert.ok(inputs.has(name), `${name} is missing from the test inputs`);
  assert.ok(test.inputs.some((input) => input.dependentTasksOutputFiles));
  assert.ok(
    test.dependsOn.some(
      ({ projects, target }) => projects?.includes('@emdash/workspace-server') && target === 'build'
    )
  );
});

it('requires the shared-host job and lets it skip nothing', () => {
  const workflow = read('.github/workflows/ci.yml');
  const job = /^ {2}shared-host:\n(?: {4}.*\n|\n)+/m.exec(workflow)?.[0] ?? '';

  assert.match(job, /EMDASH_TEST_REQUIRE_SHARED_HOST: '1'\n +run: .*shared-host-e2e/);
  assert.doesNotMatch(job, /permissions:|secrets\.|continue-on-error/);
  assert.match(workflow, /required=.*\bshared-host\b/);
  assert.match(workflow, /needs: \[.*\bshared-host\b/);
});
