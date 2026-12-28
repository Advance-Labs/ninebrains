/**
 * F3: landing tiers of real git diffs, read the way K-03 reads them. The pattern-by-pattern table
 * is `packages/gates-core/src/classify.test.ts`; `merge-pr.mjs` joins it in stage D (H-09).
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classify, landingTiers, type ChangedPath } from '@emdash/gates-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSyncRepo } from '@core/features/landing/node/landing-git';
import { git } from './factory-world';

const D = 'apps/emdash-desktop/src';
const F = `${D}/core/features`;
const C = 'packages/core/src';
const WS = 'apps/workspace-server';
/** A file of each security path of 02-execution.md: ownership of C0, E, H, J, K, N, P, O; rule 9. */
const OWNED = [
  `${C}/runtimes/factory/api/fleet.ts`,
  'packages/brain-core/src/types.ts',
  `${D}/core/primitives/app-identity/api/fork-flags.ts`,
  `${F}/landing/api/classify.ts`,
  `${F}/brain/node/budgets.ts`,
  `${F}/intake/node/trust.ts`,
  `${F}/issues/node/x.ts`,
  `${F}/lanes/node/job-worktrees.ts`,
  `${F}/gates/node/runner/gate-runner.ts`,
  `${F}/exec-runs/api/node/sandbox-settings.ts`,
  `${F}/escalations/node/x.ts`,
  `${F}/machines/node/factory-identity/key.ts`,
  `${F}/github/node/services/git-credential-server.ts`,
  `${D}/main/host/presence.ts`,
  `${D}/core/services/notifications/node/x.ts`,
  `${D}/core/services/pull-requests/node/x.ts`,
  `${C}/primitives/agent-env/x.ts`,
  `${C}/runtimes/acp/node/session/permission-broker.ts`,
  'packages/plugins/src/issues/impl/github/index.ts',
  'packages/wire/src/api/transports/websocket.ts',
  `${WS}/src/commands/triage.ts`,
  `${WS}/src/daemon/x.ts`,
  `${WS}/host-setup/setup.sh`,
  'apps/mobile/src/x.ts',
  '.github/workflows/release.yml',
  'tooling/scripts/merge-pr.mjs',
  'tooling/git-hooks/pre-push',
  'docs/THREAT-MODEL.md',
];
const PLAIN = `${D}/renderer/lib/plain.ts`;
const PROTECTED = `${F}/gates/node/protected.ts`;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'nb-f3-')));
const remote = join(root, 'remote.git');
const work = join(root, 'work');
const write = (path: string, content: string) => {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), content);
};

/** Commits `change` on a factory branch off main and reads it back as main would. */
async function diff(jobId: string, change: () => void): Promise<ChangedPath[]> {
  git(work, 'checkout', '-qf', '-B', jobId, 'main');
  change();
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', jobId);
  git(work, 'push', '-q', remote, `${jobId}:refs/heads/factory/${jobId}`);
  const repo = await openSyncRepo(
    { dir: join(root, 'landing'), remoteUrlOf: () => remote },
    { repo: 'o/r', baseBranch: 'main', jobId, token: 'unused', withHead: true }
  );
  const [parent] = await repo.parents(repo.head!);
  return repo.changedPaths(parent!, repo.head!);
}

beforeAll(() => {
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', work);
  write(PLAIN, 'export const a = 1;\n');
  write(PROTECTED, 'export const gate = 1;\n'.repeat(20));
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', remote, 'main');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('F3 tiers of real diffs', () => {
  it('counts an ordinary source edit as low', async () => {
    const paths = await diff('low', () => write(PLAIN, 'export const a = 2;\n'));
    expect(classify(paths, landingTiers)).toBe('low');
  });

  it('counts both sides of a protected file renamed into src/', async () => {
    const to = `${D}/renderer/lib/moved.ts`;
    const paths = await diff('rename', () => renameSync(join(work, PROTECTED), join(work, to)));
    expect(paths).toEqual([expect.objectContaining({ path: to, previousPath: PROTECTED })]);
    expect(classify(paths, landingTiers)).not.toBe('low');
  });

  it('hands a symlink to a human', async () => {
    const paths = await diff('link', () => symlinkSync('plain.ts', join(work, `${PLAIN}.link.ts`)));
    expect(classify(paths, landingTiers)).toBe('human_only');
  });

  it('never rates a security path low', async () => {
    const paths = await diff('owned', () => OWNED.forEach((path) => write(path, 'x\n')));
    expect(paths).toHaveLength(OWNED.length);
    expect(paths.filter((p) => classify([p], landingTiers) === 'low').map((p) => p.path)).toEqual(
      []
    );
  });
});
