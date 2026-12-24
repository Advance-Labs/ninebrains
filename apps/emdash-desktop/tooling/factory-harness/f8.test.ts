/**
 * F8: what K-03 makes of each PR head, over the head K-02 really pushed: verdicts, "Update branch",
 * red CI and every way someone else can move the branch.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IllegalTransitionError, mergedUnchanged } from '@ninebrains/brain-core';
import { afterEach, describe, expect, it } from 'vitest';
import { digestLines } from '@core/features/mission-control/browser/rows';
import {
  commit,
  git,
  startFactoryWorld,
  type FactoryWorld,
  type WorldOptions,
} from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

const FOREIGN = 'The PR head was pushed by someone other than the factory.';

/** A job with its PR open and CI green, synced once. */
async function open(options: WorldOptions = {}) {
  world = await startFactoryWorld(options);
  const { id } = await world.file(1);
  await world.opened(id);
  const pushed = world.job(id).landing!.lastFactoryPushSha!;
  const sync = async () => {
    await world.app.sync.poll();
    return world.job(id);
  };
  const { hub } = world;
  git(hub, 'fetch', '-q', 'origin');
  const advanceMain = () => {
    git(hub, 'checkout', '-q', '-B', 'main', 'origin/main');
    const sha = commit(hub, { 'other.txt': 'other\n' });
    git(hub, 'push', '-q', 'origin', 'main');
    return sha;
  };
  const push = (sha: string) =>
    git(hub, 'push', '-qf', 'origin', `${sha}:refs/heads/factory/${id}`);
  const commitTree = (tree: string, ...parents: string[]) =>
    git(hub, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'merge');
  const mergeTree = (a: string, b: string) => git(hub, 'merge-tree', '--write-tree', a, b);
  return { id, pushed, sync, hub, advanceMain, push, commitTree, mergeTree };
}
type Open = Awaited<ReturnType<typeof open>>;

describe.skipIf(process.platform === 'win32')('F8 landing verdicts', () => {
  it('never calls an unverified job ready', async () => {
    world = await startFactoryWorld({ unverified: true });
    const { id } = await world.file(1);
    await world.until(() => world.job(id).landing?.state === 'needs_human');
    world.pr.checks = 'SUCCESS';
    await world.app.sync.poll();
    expect(world.job(id).landing?.state).toBe('needs_human');
    expect(world.pulls.every((pull) => pull.draft)).toBe(true);
  });

  it('readies the squash commit, survives "Update branch", lands unchanged', async () => {
    const f = await open();
    // The PR head is main's single commit on the base.
    expect(git(world.remote, 'rev-list', '--count', `main..factory/${f.id}`)).toBe('1');
    world.pr.checks = 'SUCCESS';
    expect((await f.sync()).landing?.state).toBe('ready');
    expect(world.pulls[0]!.draft).toBe(false);

    const main = f.advanceMain();
    const update = f.commitTree(f.mergeTree(main, f.pushed), f.pushed, main);
    f.push(update);
    expect((await f.sync()).landing).toMatchObject({ state: 'ready', prHeadSha: update });

    git(f.hub, 'checkout', '-q', '-B', 'main', 'origin/main');
    git(f.hub, 'merge', '-q', '--squash', update);
    git(f.hub, 'commit', '-qm', 'squash');
    git(f.hub, 'push', '-q', 'origin', 'main');
    world.pr.merged = { sha: git(f.hub, 'rev-parse', 'HEAD'), head: update };
    world.pr.status = 'merged';
    const landed = await f.sync();
    expect(landed.landing?.state).toBe('landed');
    expect(mergedUnchanged(landed.landing!)).toBe(true);
    expect(world.errors).toEqual([]);
  });

  it('requeues red CI after done, and still refuses done to ready without a landing', async () => {
    const f = await open();
    await world.app.gate.pause('user', 'held for the test');
    world.pr.checks = 'FAILURE';
    expect(await f.sync()).toMatchObject({ state: 'ready', requeueReason: 'ci_red' });

    const user = { role: 'brain', brainId: 'user' } as const;
    const { brain } = world.app;
    const hand = { role: 'lane', laneId: 'hand', projectId: 'p1' } as const;
    brain.upsertLane(user, { id: 'hand', projectId: 'p1', provider: 'claude', status: 'idle' });
    const plain = brain.createJob(user, { projectId: 'p1', title: 'plain' });
    brain.claimJob(hand, plain.id, { start: true });
    brain.completeJob(hand, plain.id, { summary: 'by hand' });
    expect(brain.recordGateResult(user, plain.id, { pass: true }).state).toBe('done');
    expect(() => brain.requeueFactoryJob(user, plain.id, 'ci_red', 'x')).toThrow(
      IllegalTransitionError
    );
  });

  it.each<[string, (f: Open) => void]>([
    [
      'a whitespace change inside a string, in the merge',
      (f) => {
        const main = f.advanceMain();
        git(f.hub, 'checkout', '-q', '-B', 'evil', f.pushed);
        git(f.hub, 'merge', '-q', '--no-commit', main);
        f.push(commit(f.hub, { 'lib.js': 'const s = "a  b";\n' }));
      },
    ],
    [
      'a crafted second parent',
      (f) => {
        const main = f.advanceMain();
        const foreign = f.commitTree(git(f.hub, 'rev-parse', `${main}^{tree}`), f.pushed);
        f.push(f.commitTree(f.mergeTree(main, f.pushed), f.pushed, foreign));
      },
    ],
    [
      'a commit from the lane, so the verdict is about another SHA',
      (f) => {
        git(f.hub, 'checkout', '-q', '-B', 'lane', f.pushed);
        f.push(commit(f.hub, { 'app.txt': 'sneaked\n' }));
      },
    ],
  ])('hands %s to a human with a digest line', async (_name, move) => {
    const f = await open();
    move(f);
    world.pr.checks = 'SUCCESS';
    const after = await f.sync();
    expect(after.landing).toMatchObject({ state: 'needs_human', reason: FOREIGN });
    expect(world.pulls[0]!.draft).toBe(true);
    const lines = digestLines(
      [{ id: after.id, jobId: after.id, name: after.title, stall: null } as never],
      [{ id: after.id, state: after.state, reason: after.reason, landing: after.landing } as never]
    );
    expect(lines).toEqual([expect.objectContaining({ kind: 'blocked', detail: FOREIGN })]);
  });

  it('neither gates nor pushes an uncommitted change', async () => {
    const f = await open({
      worker: ({ cwd, complete }) => {
        commit(cwd, { 'app.txt': 'committed\n' });
        writeFileSync(join(cwd, 'app.txt'), 'uncommitted\n');
        complete();
      },
    });
    expect(git(world.remote, 'show', `factory/${f.id}:app.txt`)).toBe('committed');
  });
});
