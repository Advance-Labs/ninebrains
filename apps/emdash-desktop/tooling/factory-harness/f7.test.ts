/**
 * F7: dispatch budgets, the persistent Pause and restarts, through the composed Brain.
 *
 * The 2 h sleep and the 40 minute slot wait need fake clocks: `brain/node/factory-run.test.ts`
 * covers them on the same `FactoryRunner`. A red base does NOT pause dispatch yet, so stage B's
 * F7 is not met: the last test pins what happens today.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { REPO, startFactoryWorld, type FactoryWorld, type Worker } from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

const pause = () => world.app.gate.current;
const hang: Worker = () => new Promise<void>(() => {});

describe.skipIf(process.platform === 'win32')('F7 budgets and restarts', () => {
  it('pauses at the fourth PR with three open', { timeout: 60_000 }, async () => {
    world = await startFactoryWorld();
    for (const n of [1, 2, 3]) {
      const job = await world.file(n);
      await world.opened(job.id);
    }
    const fourth = await world.file(4);
    await world.until(() => pause().paused);

    expect(pause().reason).toBe('3 factory pull requests open (limit 3)');
    expect(world.job(fourth.id).state).toBe('ready');
    expect(world.pushed()).toHaveLength(3);
  });

  it('pauses on a second concurrent job with a limit of one', async () => {
    world = await startFactoryWorld({ lanes: 2, worker: hang });
    await world.file(1);
    await world.until(() => world.runs.length === 1);
    const second = await world.file(2);
    await world.until(() => pause().paused);

    expect(pause().reason).toBe('1 factory jobs running (limit 1)');
    expect(world.job(second.id).state).toBe('ready');
    expect(world.runs).toHaveLength(1);
  });

  it('lists every tripped rule, survives a restart and resumes only with presence', async () => {
    world = await startFactoryWorld({ budgets: { maxOpenFactoryPrs: 0 } });
    world.control.freeDiskGb = 5;
    const job = await world.file(1);
    await world.until(() => pause().paused);
    expect(pause().reason!.split('\n')).toEqual([
      '0 factory pull requests open (limit 0)',
      expect.stringMatching(/disk/i),
    ]);

    await world.restart();
    expect(await world.app.gate.paused()).toBe(true);

    world.control.present = false;
    expect(await world.app.service.resumeFactory()).toMatchObject({
      success: false,
      error: { type: 'forbidden' },
    });
    expect(await world.app.gate.paused()).toBe(true);
    expect(world.job(job.id).state).toBe('ready');
    expect(world.runs).toEqual([]);
    expect(world.pushed()).toEqual([]);
  });

  it('requeues a job the quit interrupted, without a block, in the same worktree', async () => {
    world = await startFactoryWorld({ worker: hang });
    const job = await world.file(1);
    await world.until(() => world.runs.length === 1);
    // Held, so the job can be seen as the restart left it. Quit and auto-update share a dispose.
    await world.app.gate.pause('user', 'held for the test');
    await world.restart();

    expect(world.job(job.id)).toMatchObject({
      state: 'ready',
      requeueReason: 'interrupted',
      attempts: 0,
    });
    expect(await world.app.service.resumeFactory()).toMatchObject({ success: true });
    await world.until(() => world.runs.length === 2);
    expect(world.runs[1]!.cwd).toBe(world.runs[0]!.cwd);
    expect(world.pushed()).toEqual([]);
  });

  // KNOWN GAP (owners J and K): intake creates jobs with no `baseBranch`, so J-02 never reads base
  // CI for them, and `create-ninebrains-services.ts` passes no `baseCi` at all. When both are fixed,
  // give the harness gate `sync.baseCi` and assert the pause and "CI is red" here instead.
  it('KNOWN GAP: a red base does not pause dispatch of an intake job', async () => {
    world = await startFactoryWorld();
    const first = await world.file(1);
    await world.opened(first.id);
    world.pr.baseCi = 'failure';
    await world.app.sync.poll();
    expect(world.app.sync.baseCi.get(REPO, 'main')).toBe('red');

    // Held, so the second job is read before a dispatch gives its worktree a base branch.
    await world.app.gate.pause('user', 'held for the test');
    const second = await world.file(2);
    expect(second.baseBranch).toBeFalsy();
    expect(await world.app.service.resumeFactory()).toMatchObject({ success: true });

    await world.until(() => world.runs.length === 2);
    expect(pause().paused).toBe(false);
  });
});
