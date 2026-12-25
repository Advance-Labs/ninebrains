import { Brain, InMemoryBrainStore, type Job, type JobLanding } from '@ninebrains/brain-core';
import { describe, expect, it, vi } from 'vitest';
import { factoryBudgetsSchema, type FactoryBudgets } from '../api/factory-budgets';
import { DEFAULT_FACTORY_STATE, type FactoryState } from '../contributions/settings';
import { FactoryBudgetGate, type FactoryGateDeps } from './budgets';
import { APP_IDENTITY, Dispatcher, type DispatchLane } from './dispatcher';

/** 2026-03-10 12:00 in Toronto. */
const NOON = Date.parse('2026-03-10T16:00:00Z');
const HOUR = 3_600_000;

function world(over: Partial<FactoryGateDeps> = {}) {
  const clock = { now: NOON };
  const brain = new Brain({ store: new InMemoryBrainStore(), now: () => ++clock.now });
  let stored: FactoryState = DEFAULT_FACTORY_STATE;
  let budgets: FactoryBudgets = factoryBudgetsSchema.parse({});
  const deps: FactoryGateDeps = {
    brain,
    budgets: async () => budgets,
    state: { get: async () => stored, set: async (next) => void (stored = next) },
    freeDiskGb: async () => 100,
    now: () => clock.now,
    ...over,
  };
  let n = 0;
  const factoryJob = (extra: { repo?: string; baseBranch?: string } = {}): Job =>
    brain.createJob(APP_IDENTITY, {
      projectId: 'p1',
      title: `job ${++n}`,
      source: {
        kind: 'github-issue',
        externalId: `o/r#${n}`,
        url: `https://github.com/o/r/issues/${n}`,
        trusted: true,
        trustedLabelAt: NOON,
        trustedContentHash: 'hash',
      },
      ...extra,
    });
  const lane = (id: string) =>
    brain.upsertLane(APP_IDENTITY, { id, projectId: 'p1', provider: 'claude', status: 'idle' });
  const run = (job: Job, laneId = 'A') => {
    lane(laneId);
    brain.assignJob(APP_IDENTITY, job.id, laneId);
    brain.startRun(APP_IDENTITY, { jobId: job.id, laneId, mode: 'unattended' });
  };
  return {
    brain,
    clock,
    deps,
    gate: new FactoryBudgetGate(deps),
    factoryJob,
    run,
    pause: () => stored.pause,
    setBudgets: (next: Partial<FactoryBudgets>) => (budgets = { ...budgets, ...next }),
  };
}

const landing = (n: number): JobLanding => ({
  state: 'pr_open',
  tier: 'low',
  repo: 'o/r',
  branch: `factory/${n}`,
  baseBranch: 'main',
  prNumber: n,
  prHeadSha: null,
  ci: 'pending',
  mergeable: null,
  lastFactoryPushSha: null,
  baseSyncSha: null,
  mergedSha: null,
  mergedHeadSha: null,
  mergedTreeMatches: null,
  mergedBy: null,
  mergedAt: null,
  reason: null,
  updatedAt: NOON,
});

async function trips(w: ReturnType<typeof world>, rule: RegExp, job = w.factoryJob()) {
  expect(await w.gate.allow(job)).toBe(false);
  expect(w.pause()).toMatchObject({ paused: true, source: 'budget' });
  expect(w.pause().reason).toMatch(rule);
}

describe('factory budgets (J-02)', () => {
  it('allows a job inside every budget', async () => {
    const w = world();
    expect(await w.gate.allow(w.factoryJob())).toBe(true);
    expect(w.pause().paused).toBe(false);
  });

  it('pauses on concurrency 1', async () => {
    const w = world();
    w.run(w.factoryJob());
    await trips(w, /running/);
  });

  it('pauses on the open PR cap', async () => {
    const w = world();
    w.setBudgets({ maxOpenFactoryPrs: 1 });
    const job = w.factoryJob();
    w.brain.updateLanding(APP_IDENTITY, job.id, landing(1));
    await trips(w, /pull request/);
  });

  it('does not count the job under test against the open PR cap', async () => {
    const w = world();
    const [first] = [1, 2, 3].map((n) => {
      const job = w.factoryJob();
      w.run(job, `l${n}`);
      const lane = { role: 'lane', laneId: `l${n}`, projectId: 'p1' } as const;
      w.brain.completeJob(lane, job.id, { summary: 's' });
      w.brain.recordGateResult(APP_IDENTITY, job.id, { pass: true });
      w.brain.updateLanding(APP_IDENTITY, job.id, landing(n));
      return job;
    });
    w.brain.requeueFactoryJob(APP_IDENTITY, first!.id, 'ci_red');
    expect(await w.gate.allow(w.brain.getJob(APP_IDENTITY, first!.id))).toBe(true);
    await trips(w, /3 factory pull requests open/);
  });

  it('lets a job that already started today run again at the daily cap', async () => {
    const w = world();
    w.setBudgets({ maxConcurrentFactoryJobs: 100 });
    const jobs = Array.from({ length: 10 }, (_, i) => {
      const job = w.factoryJob();
      w.run(job, `l${i}`);
      return job;
    });
    expect(await w.gate.allow(jobs[0]!)).toBe(true);
    await trips(w, /10 factory jobs started today/);
  });

  it('pauses after MAX_JOBS_PER_DAY, counting the day in Toronto', async () => {
    const w = world();
    w.setBudgets({ maxConcurrentFactoryJobs: 100 });
    w.clock.now = NOON - 13 * HOUR; // 23:00 the day before
    w.run(w.factoryJob(), 'old');
    w.clock.now = NOON;
    for (let i = 0; i < 9; i++) w.run(w.factoryJob(), `l${i}`);
    expect(await w.gate.allow(w.factoryJob())).toBe(true);
    w.run(w.factoryJob(), 'tenth');
    await trips(w, /today/);
  });

  it('pauses on the dollar cap and starts a new day at zero', async () => {
    const w = world();
    await w.gate.recordSpend(20);
    await w.gate.recordSpend(5);
    const job = w.factoryJob();
    await trips(w, /\$25/, job);
    await w.gate.resume();
    w.clock.now += 24 * HOUR;
    expect(await w.gate.allow(job)).toBe(true);
  });

  it('pauses on a red base branch', async () => {
    const w = world({ baseCi: { get: () => 'red' } });
    await trips(w, /CI is red/, w.factoryJob({ repo: 'o/r', baseBranch: 'main' }));
  });

  it('reads base CI from a status bound after construction', async () => {
    const w = world();
    const job = w.factoryJob({ repo: 'o/r', baseBranch: 'main' });
    expect(await w.gate.allow(job)).toBe(true);
    w.gate.baseCi = { get: () => 'red' };
    await trips(w, /CI is red/, job);
  });

  it('holds a job without a Pause until what the rules read is current', async () => {
    let current = false;
    const ready = vi.fn(() => current);
    const w = world({ ready, freeDiskGb: async () => 1 });
    const job = w.factoryJob();
    expect(await w.gate.allow(job)).toBe(false);
    expect(w.pause().paused).toBe(false);
    expect(ready).toHaveBeenCalledWith(job, w.pause());
    current = true;
    await trips(w, /disk/, job);
  });

  it('gives the lane to the user’s own job while factory jobs are held', async () => {
    const w = world({ ready: () => false });
    const factory = [w.factoryJob(), w.factoryJob()];
    const own = w.brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'mine' });
    const runUnattended = vi.fn(async () => {});
    const dispatcher = new Dispatcher(
      {
        brain: w.brain,
        lanes: () => [
          {
            laneId: 'A',
            projectId: 'p1',
            provider: 'claude',
            sessionRunning: true,
            asleep: false,
            worktreePath: '/w',
            mode: 'unattended',
          },
        ],
        paste: async () => 'pasted',
        runUnattended,
        factory: w.gate,
        onError: () => {},
      },
      { intervalMs: 60_000, debounceMs: 1 }
    );
    dispatcher.start();
    await vi.waitFor(() => expect(w.brain.getJob(APP_IDENTITY, own.id).laneId).toBe('A'));
    dispatcher.dispose();
    expect(factory.map((job) => w.brain.getJob(APP_IDENTITY, job.id).state)).toEqual([
      'ready',
      'ready',
    ]);
  });

  it('pauses under the free-disk floor', async () => {
    const w = world({ freeDiskGb: async () => 19 });
    await trips(w, /disk/);
  });

  it('pauses after three blocks in a row, ignoring interrupted jobs', async () => {
    const w = world();
    const block = (laneId: string) => {
      const job = w.factoryJob();
      w.run(job, laneId);
      w.brain.blockJob(APP_IDENTITY, job.id, 'stuck');
    };
    block('a');
    block('b');
    const interrupted = w.factoryJob();
    w.run(interrupted, 'c');
    w.brain.updateLanding(APP_IDENTITY, interrupted.id, { ...landing(9), prNumber: null });
    w.brain.requeueFactoryJob(APP_IDENTITY, interrupted.id, 'interrupted');
    expect(await w.gate.allow(w.factoryJob())).toBe(true);
    block('d');
    const next = w.factoryJob();
    await trips(w, /blocked/, next);
    // Resume starts the streak over.
    await w.gate.resume();
    expect(await w.gate.allow(next)).toBe(true);
  });

  it('lists every tripped rule in one reason, and the pause survives a restart', async () => {
    const w = world({ freeDiskGb: async () => 1 });
    await w.gate.recordSpend(30);
    await trips(w, /disk/);
    expect(w.pause().reason!.split('\n')).toHaveLength(2);

    const restarted = new FactoryBudgetGate({ ...w.deps, freeDiskGb: async () => 100 });
    await restarted.load();
    expect(restarted.current.paused).toBe(true);
    expect(await restarted.allow(w.factoryJob())).toBe(false);
  });

  it('appends pause and resume to the Brain event log', async () => {
    const w = world({ freeDiskGb: async () => 1 });
    await w.gate.allow(w.factoryJob());
    await w.gate.resume();
    const events = w.brain.readEvents(0).filter((e) => e.type === 'factoryPause');
    expect(events.map((e) => e.type === 'factoryPause' && e.payload.pause.paused)).toEqual([
      true,
      false,
    ]);
  });

  it('a paused factory holds factory jobs but not the user’s own', async () => {
    const w = world();
    await w.gate.pause('user', 'stop');
    const factory = w.factoryJob();
    const own = w.brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'mine' });
    const lane: DispatchLane = {
      laneId: 'A',
      projectId: 'p1',
      provider: 'claude',
      sessionRunning: true,
      asleep: false,
      worktreePath: '/w',
      mode: 'unattended',
    };
    const runUnattended = vi.fn(async () => {});
    const dispatcher = new Dispatcher({
      brain: w.brain,
      lanes: () => [lane],
      paste: async () => 'pasted',
      runUnattended,
      factory: w.gate,
      onError: () => {},
    });
    expect((await dispatcher.tick()).map((r) => r.jobId)).toEqual([own.id]);
    expect(w.brain.getJob(APP_IDENTITY, factory.id).state).toBe('ready');
  });
});
