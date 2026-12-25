import { Brain, InMemoryBrainStore, type Job } from '@ninebrains/brain-core';
import { describe, expect, it } from 'vitest';
import type { LaneAgentState, PasteOutcome } from './attended';
import { APP_IDENTITY, Dispatcher, type DispatchLane } from './dispatcher';

function lane(
  id: string,
  agent: LaneAgentState | undefined = { status: 'completed' }
): DispatchLane {
  return {
    laneId: id,
    projectId: 'p1',
    provider: 'claude',
    sessionRunning: true,
    asleep: false,
    agent,
    worktreePath: `/wt/${id}`,
  };
}

function setup(
  lanes: DispatchLane[],
  paste: (lane: DispatchLane) => PasteOutcome = () => 'pasted'
) {
  return build(lanes, paste);
}

function build(
  lanes: DispatchLane[],
  paste: (lane: DispatchLane) => PasteOutcome,
  isFactory?: () => boolean
) {
  let clock = 1_000;
  const brain = new Brain({ store: new InMemoryBrainStore(), now: () => clock++ });
  const pasted: Array<{ laneId: string; prompt: string }> = [];
  const unattended: Array<{ laneId: string; job: Job }> = [];
  const dispatcher = new Dispatcher({
    brain,
    lanes: () => lanes,
    paste: async (target, prompt) => {
      pasted.push({ laneId: target.laneId, prompt });
      return paste(target);
    },
    runUnattended: async (target, job) => void unattended.push({ laneId: target.laneId, job }),
    isFactory,
    onError: (context, error) => {
      throw new Error(`${context}: ${String(error)}`);
    },
  });
  const job = (title: string, dependsOn: string[] = []) =>
    brain.createJob(APP_IDENTITY, { projectId: 'p1', title, dependsOn });
  return { brain, dispatcher, pasted, unattended, job };
}

describe('Dispatcher', () => {
  it('gives each idle lane at most one job per tick, oldest first, and starts attended runs', async () => {
    const { brain, dispatcher, pasted, job } = setup([lane('A'), lane('B')]);
    const first = job('first');
    const second = job('second');
    job('third');

    const records = await dispatcher.tick();
    expect(records.map((r) => r.jobId).sort()).toEqual([first.id, second.id].sort());
    expect(records.every((r) => r.outcome === 'pasted')).toBe(true);
    expect(pasted).toHaveLength(2);
    expect(pasted[0]!.prompt).toContain(`complete_job with jobId "`);
    for (const r of records) expect(brain.getJob(APP_IDENTITY, r.jobId).state).toBe('running');

    // Both lanes now hold a running job: nothing more goes out.
    expect(await dispatcher.tick()).toEqual([]);
  });

  it('gives a factory job only to a Claude lane, and leaves it ready without one', async () => {
    const lanes: DispatchLane[] = [{ ...lane('A'), provider: 'codex' }];
    const { brain, dispatcher, unattended } = build(
      lanes,
      () => 'pasted',
      () => true
    );
    const factory = brain.createJob(APP_IDENTITY, {
      projectId: 'p1',
      title: 'factory',
      source: {
        kind: 'manual',
        externalId: 'm1',
        url: null,
        trusted: true,
        trustedLabelAt: 1,
        trustedContentHash: 'x',
      },
    });
    expect(await dispatcher.tick()).toEqual([]);
    expect(brain.getJob(APP_IDENTITY, factory.id).state).toBe('ready');

    lanes.push({ ...lane('B'), provider: 'claude' });
    expect(await dispatcher.tick()).toMatchObject([{ jobId: factory.id, laneId: 'B' }]);
    expect(unattended.map((u) => u.laneId)).toEqual(['B']);
  });

  it('waits on dependencies', async () => {
    const { dispatcher, job } = setup([lane('A'), lane('B')]);
    const base = job('base');
    const dependent = job('dependent', [base.id]);
    const records = await dispatcher.tick();
    expect(records.map((r) => r.jobId)).toEqual([base.id]);
    expect(records.some((r) => r.jobId === dependent.id)).toBe(false);
  });

  it('releases the job when the paste does not land', async () => {
    const { brain, dispatcher, job } = setup([lane('A')], () => 'not-ready');
    const only = job('only');
    const [record] = await dispatcher.tick();
    expect(record).toMatchObject({ jobId: only.id, outcome: 'not-ready' });
    expect(brain.getJob(APP_IDENTITY, only.id)).toMatchObject({ state: 'ready', laneId: null });
  });

  it('SEC-15 never dispatches to a lane that is awaiting input or not yet started', async () => {
    const waiting = lane('A', { status: 'awaiting-input', notificationType: 'permission_prompt' });
    const fresh: DispatchLane = { ...lane('B'), agent: undefined };
    const { dispatcher, pasted, job } = setup([waiting, fresh]);
    job('work');
    expect(await dispatcher.tick()).toEqual([]);
    expect(pasted).toEqual([]);
  });

  it('plans nothing while paused or latched by STOP', async () => {
    const { dispatcher, pasted, job } = setup([lane('A')]);
    job('work');
    dispatcher.setPaused(true);
    expect(await dispatcher.tick()).toEqual([]);
    dispatcher.setPaused(false);
    dispatcher.latch();
    expect(await dispatcher.tick()).toEqual([]);
    expect(pasted).toEqual([]);
    dispatcher.clearStop();
    expect(await dispatcher.tick()).toHaveLength(1);
  });

  it('T37 keeps a user pause across STOP and Clear STOP', async () => {
    const { dispatcher, job } = setup([lane('A')]);
    job('work');
    dispatcher.setPaused(true);
    dispatcher.latch();
    dispatcher.clearStop();
    expect(dispatcher.state).toMatchObject({ paused: true, stopLatched: false });
    expect(await dispatcher.tick()).toEqual([]);
  });

  it('runs a factory job unattended whatever mode its lane slot is in', async () => {
    const { dispatcher, pasted, unattended, job } = build(
      [lane('A')],
      () => 'pasted',
      () => true
    );
    const work = job('from an issue');
    const [record] = await dispatcher.tick();
    expect(record).toMatchObject({ jobId: work.id, mode: 'unattended', outcome: 'started' });
    expect(unattended).toHaveLength(1);
    expect(pasted).toEqual([]);
  });

  it('hands unattended lanes to the run path instead of pasting', async () => {
    const { dispatcher, pasted, unattended, job } = setup([lane('A')]);
    dispatcher.setMode('A', 'unattended');
    const work = job('work');
    const [record] = await dispatcher.tick();
    expect(record).toMatchObject({ jobId: work.id, mode: 'unattended', outcome: 'started' });
    expect(pasted).toEqual([]);
    expect(unattended.map((u) => u.job.id)).toEqual([work.id]);
    dispatcher.dispose();
  });

  it("adopts each lane's persisted mode, so a restart keeps it", async () => {
    const persisted: DispatchLane = { ...lane('A'), mode: 'unattended' };
    const { dispatcher, pasted, unattended, job } = setup([persisted]);
    // A fresh dispatcher knows nothing yet: attended until the first round reads the lane.
    expect(dispatcher.modeOf('A')).toBe('attended');
    const work = job('work');
    const [record] = await dispatcher.tick();
    expect(record).toMatchObject({ jobId: work.id, mode: 'unattended', outcome: 'started' });
    expect(pasted).toEqual([]);
    expect(unattended).toHaveLength(1);
    expect(dispatcher.state.laneModes).toEqual({ A: 'unattended' });
  });

  it('lets the lane record win over an unpersisted mode change', async () => {
    const attended: DispatchLane = { ...lane('A'), mode: 'attended' };
    const { dispatcher, pasted, unattended, job } = setup([attended]);
    dispatcher.setMode('A', 'unattended');
    job('work');
    const [record] = await dispatcher.tick();
    expect(record).toMatchObject({ mode: 'attended', outcome: 'pasted' });
    expect(pasted).toHaveLength(1);
    expect(unattended).toEqual([]);
    dispatcher.dispose();
  });

  describe('#140 stale Brain lanes', () => {
    // A lane row the app no longer runs: removed while the app was down, or from an older profile.
    const stale = (brain: Brain, id: string) =>
      brain.upsertLane(APP_IDENTITY, { id, projectId: 'p1', provider: 'claude', status: 'idle' });

    it('parks a lane with no live lane behind it, so a ready job is never planned onto it', async () => {
      const { brain, dispatcher, pasted, job } = setup([]);
      stale(brain, 'ghost');
      const ready = job('check-running');

      expect(await dispatcher.tick()).toEqual([]);
      expect(brain.store.getLane('ghost')?.status).toBe('asleep');
      expect(brain.getJob(APP_IDENTITY, ready.id).state).toBe('ready');
      expect(pasted).toEqual([]);
    });

    it('gives the job to the live lane when a stale one is also idle', async () => {
      const { brain, dispatcher, job } = setup([lane('A')]);
      // Ordered so the stale lane would be the first candidate.
      stale(brain, '0-ghost');
      const ready = job('check-running');

      const records = await dispatcher.tick();
      expect(records.map((r) => [r.jobId, r.laneId])).toEqual([[ready.id, 'A']]);
      expect(brain.getJob(APP_IDENTITY, ready.id).state).toBe('running');
    });

    it('keeps a held job held, with its lane and active job, when that lane is parked', async () => {
      const { brain, dispatcher, job } = setup([]);
      stale(brain, 'G');
      const held = job('in-flight');
      brain.assignJob(APP_IDENTITY, held.id, 'G');
      const activeBefore = brain.store.getLane('G')?.activeJobId;

      await dispatcher.tick();
      expect(brain.store.getLane('G')?.status).toBe('asleep');
      expect(brain.store.getLane('G')?.activeJobId).toBe(activeBefore);
      const after = brain.getJob(APP_IDENTITY, held.id);
      expect(after.state).toBe('claimed');
      expect(after.laneId).toBe('G');
    });

    it('waits out a grace period after start, while the live lane list is still loading', async () => {
      let clock = 0;
      const lanes: DispatchLane[] = [];
      const brain = new Brain({ store: new InMemoryBrainStore(), now: () => clock });
      const dispatcher = new Dispatcher(
        {
          brain,
          lanes: () => lanes,
          paste: async () => 'pasted',
          runUnattended: async () => {},
          onError: (context, error) => {
            throw new Error(`${context}: ${String(error)}`);
          },
        },
        { now: () => clock, staleGraceMs: 15_000 }
      );
      stale(brain, 'A');
      dispatcher.start();
      dispatcher.dispose();

      clock = 1_000; // the lane service has not loaded yet: no live lanes
      await dispatcher.tick();
      expect(brain.store.getLane('A')?.status).toBe('idle');

      clock = 16_000; // still no live lane after the grace period: it really is stale
      await dispatcher.tick();
      expect(brain.store.getLane('A')?.status).toBe('asleep');
    });

    it('makes a parked lane plannable again once it is live', async () => {
      const lanes: DispatchLane[] = [];
      const { brain, dispatcher, job } = setup(lanes);
      stale(brain, 'A');
      await dispatcher.tick();
      expect(brain.store.getLane('A')?.status).toBe('asleep');

      lanes.push(lane('A'));
      const ready = job('after-wake');
      const records = await dispatcher.tick();
      expect(records.map((r) => [r.jobId, r.laneId])).toEqual([[ready.id, 'A']]);
    });
  });
});
