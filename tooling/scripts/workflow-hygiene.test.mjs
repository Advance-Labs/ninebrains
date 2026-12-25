// Run: node --test tooling/scripts/workflow-hygiene.test.mjs
//
// Agents cannot push workflow files (software-factory swarm rule 12), so a workflow change ships as
// a patch under agents/plans/software-factory/patches/. These assertions judge a temp copy of
// .github with every still-unapplied H-07 patch applied: they pass before and after Lucas applies
// them. Once applied, delete the H-07 patches and the apply step below, so a revert cannot hide.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = mkdtempSync(path.join(tmpdir(), 'workflow-hygiene-'));
after(() => rmSync(temp, { recursive: true, force: true }));
cpSync(path.join(root, '.github'), path.join(temp, '.github'), { recursive: true });

for (const patch of globSync('agents/plans/software-factory/patches/H-07-*.patch', { cwd: root })) {
  const apply = (...args) =>
    execFileSync('git', ['apply', ...args, path.join(root, patch)], { cwd: temp, stdio: 'pipe' });
  try {
    apply('--check');
  } catch {
    continue; // Already applied, or stale: the assertions judge the files either way.
  }
  apply();
}

const read = (file, base = temp) =>
  readFileSync(path.join(base, file), 'utf8').replaceAll('\r\n', '\n');
const workflows = globSync('.github/workflows/*.yml', { cwd: temp });
const actions = globSync('.github/actions/*/action.yml', { cwd: temp });
const jobs = (file) => {
  const body = read(file).split(/^jobs:\n/m)[1] ?? '';
  return body.split(/^(?= {2}[\w-]+:\n)/m).filter((job) => /^ {2}[\w-]+:/.test(job));
};
const jobName = (job) => job.trim().split(':')[0];

it('pins every third-party action to a commit SHA', () => {
  for (const file of [...workflows, ...actions]) {
    for (const [, ref] of read(file).matchAll(/^\s*(?:- )?uses: (\S+)/gm)) {
      if (!ref.startsWith('./')) assert.match(ref, /@[0-9a-f]{40}$/, `${file}: ${ref}`);
    }
  }
});

it('gives every workflow a read-only default token', () => {
  for (const file of workflows) {
    const block = /^permissions:\n((?: {2}.*\n)+)/m.exec(read(file))?.[1];
    assert.ok(block, `${file} has no top-level permissions`);
    assert.doesNotMatch(block, /write/, file);
  }
});

it('persists no checkout credential in the on-demand and server release workflows', () => {
  for (const name of [
    'build-matrix',
    'code-consistency-check',
    'workspace-server-package-check',
    'release-workspace-server',
  ]) {
    const steps = read(`.github/workflows/${name}.yml`).split(/^(?= {6}- )/m);
    for (const step of steps.filter((s) => s.includes('uses: actions/checkout@'))) {
      assert.match(step, /persist-credentials: false/, name);
    }
  }
});

it('puts every job that reads a secret in the release Environment', () => {
  const readers = workflows.flatMap((file) =>
    jobs(file)
      .filter((job) => /\bsecrets\./.test(job))
      .map((job) => [`${file} ${jobName(job)}`, job])
  );
  assert.ok(readers.length > 0);
  for (const [name, job] of readers) assert.match(job, /^ {4}environment: release$/m, name);
});

it('runs ci on merge_group, over every project', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /^ {2}merge_group:$/m);
  // `nx affected` has no dependable base on a queue ref, so a queued commit tests everything.
  assert.match(ci, /NX_SCOPE: .*github\.event_name == 'merge_group'/);
});

it('no longer says the repository is private', () => {
  const stale =
    /the private repo\b|repo is private|private repository is|private repo, free|private free-plan/i;
  for (const file of [...workflows, '.github/CODEOWNERS']) {
    assert.doesNotMatch(read(file).replaceAll(/\n#\s*/g, ' '), stale, file);
  }
  for (const file of ['CONTRIBUTING.md', 'tooling/scripts/merge-pr.mjs']) {
    assert.doesNotMatch(read(file, root).replaceAll(/\n \*\s*/g, ' '), stale, file);
  }
});
