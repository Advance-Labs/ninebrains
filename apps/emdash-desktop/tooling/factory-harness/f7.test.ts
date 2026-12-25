/**
 * F7: dispatch budgets, the persistent Pause and restarts, through the composed Brain.
 *
 * The 2 h sleep and the 40 minute slot wait need fake clocks: `brain/node/factory-run.test.ts`
 * covers them on the same `FactoryRunner`.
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

  it('pauses before an intake job starts on a red base', async () => {
    world = await startFactoryWorld();
    // Held by the disk rule alone, so the job is on record before its base goes red.
    world.control.freeDiskGb = 5;
    const job = await world.file(1);
    expect(job.baseBranch).toBe('main');
    await world.until(() => pause().paused);

    world.control.freeDiskGb = 100;
    world.pr.baseCi = 'failure';
    await world.app.sync.poll();
    expect(world.app.sync.baseCi.get(REPO, 'main')).toBe('red');
    expect(await world.app.service.resumeFactory()).toMatchObject({ success: true });
    await world.until(() => pause().paused);

    expect(pause().reason).toBe(`CI is red on ${REPO} main`);
    expect(world.job(job.id).state).toBe('ready');
    expect(world.runs).toEqual([]);
  });

  it('starts nothing on a base that is already red when the issue is filed', async () => {
    world = await startFactoryWorld();
    world.pr.baseCi = 'failure';
    const job = await world.file(1);
    await world.until(() => pause().paused);

    expect(pause().reason).toBe(`CI is red on ${REPO} main`);
    expect(world.job(job.id).state).toBe('ready');
    expect(world.runs).toEqual([]);
  });

  it.each(['close', 'unlabel'] as const)(
    'archives a waiting job on %s during a Pause, and Resume starts no run',
    async (change) => {
      world = await startFactoryWorld();
      // Paused by a rule, so the job is on record: intake itself is idle during a Pause.
      world.control.budgets.maxOpenFactoryPrs = 0;
      const job = await world.file(1);
      await world.until(() => pause().paused);
      world.control.budgets.maxOpenFactoryPrs = 3;

      world.issues[change](1);
      expect(await world.app.service.resumeFactory()).toMatchObject({ success: true });
      await world.until(() => world.job(job.id).archivedAt !== null || world.runs.length > 0);
      // A job filed now runs, so the dispatcher had its turn at the archived one too.
      const next = await world.file(2);
      await world.opened(next.id);

      expect(world.job(job.id).archivedAt).not.toBeNull();
      expect(world.runs.map((run) => run.jobId)).toEqual([next.id]);
    }
  );

  it('reads the issues again after a restart before it starts a job', async () => {
    world = await startFactoryWorld({ budgets: { maxOpenFactoryPrs: 0 } });
    const job = await world.file(1);
    await world.until(() => pause().paused);
    world.control.budgets.maxOpenFactoryPrs = 3;
    await world.restart(() => {
      // Resumed and closed as the app went down: the stored record is no longer a Pause.
      world.clearStoredPause();
      world.issues.close(1);
      // The dispatcher has its first rounds before intake knows.
      world.control.issuesDelayMs = 1_000;
    });
    await world.until(() => world.job(job.id).archivedAt !== null || world.runs.length > 0);

    expect(world.job(job.id).archivedAt).not.toBeNull();
    expect(world.runs).toEqual([]);
  });
});
