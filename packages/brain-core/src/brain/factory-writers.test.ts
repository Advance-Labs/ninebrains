import { describe, expect, it } from 'vitest';
import { BRAIN, LANE_A, STORES, finish, makeBrain, tempDir } from '../../test/helpers';
import { dispatchTick } from '../dispatch/tick';
import { openNodeSqliteConnection } from '../store/sqlite/connection';
import { MIGRATIONS, migrate } from '../store/sqlite/migrations';
import { SqliteBrainStore } from '../store/sqlite/sqlite-store';
import type { BrainStore } from '../store/store';
import type { Job, JobLanding, JobSource } from '../types';
import { Brain } from './brain';

const source: JobSource = {
  kind: 'github-issue',
  externalId: 'o/r#1',
  url: 'https://github.com/o/r/issues/1',
  trusted: true,
  trustedLabelAt: 5,
  trustedContentHash: 'abc',
};

const landing: JobLanding = {
  state: 'ci_pending',
  tier: 'standard',
  repo: 'o/r',
  branch: 'factory/j',
  baseBranch: 'main',
  prNumber: 1,
  prHeadSha: 'a',
  ci: 'red',
  mergeable: null,
  lastFactoryPushSha: 'a',
  baseSyncSha: null,
  mergedSha: null,
  mergedHeadSha: null,
  mergedTreeMatches: null,
  mergedBy: null,
  mergedAt: null,
  reason: null,
  updatedAt: 1,
};

const create = (brain: Brain, extra: Partial<Parameters<Brain['createJob']>[1]> = {}) =>
  brain.createJob(BRAIN, { projectId: 'p1', title: 't', ...extra });

/** A done factory job with an open landing. */
function doneFactoryJob(brain: Brain): Job {
  const job = create(brain);
  finish(brain, LANE_A, job.id);
  return brain.updateLanding(BRAIN, job.id, landing);
}

const laneJob = (brain: Brain) => brain.listLanes(BRAIN).find((l) => l.id === 'A')!.activeJobId;

describe.each(STORES)('factory job writers (%s)', (_name, createStore) => {
  const setup = (): { store: BrainStore; brain: Brain } => {
    const store = createStore();
    return { store, brain: makeBrain(store) };
  };

  it('stores the factory fields and returns the existing job for a duplicate source', () => {
    const { brain } = setup();
    const job = create(brain, { priority: 1, source, repo: 'o/r', baseBranch: 'dev' });
    expect(brain.getJob(BRAIN, job.id)).toMatchObject({
      priority: 1,
      source,
      repo: 'o/r',
      baseBranch: 'dev',
    });
    expect(create(brain, { title: 'again', source }).id).toBe(job.id);
    expect(brain.getJob(BRAIN, job.id).title).toBe('t');
    expect(create(brain, { projectId: 'p2', source }).id).not.toBe(job.id);
    expect(brain.listJobs(BRAIN)).toHaveLength(2);
    expect(() => create(brain, { priority: 9 as never })).toThrow(/priority/);
  });

  it('keeps the gate floor for a factory job', () => {
    const brain = new Brain({ store: createStore(), resolveGateFloor: () => ['tests'] });
    const job = create(brain, { source, priority: 0, gateSpec: { gates: [] } });
    expect(job.gateSpec?.gates).toEqual(['tests']);
  });

  it('compiles plan nodes with factory fields, once per source', () => {
    const { brain } = setup();
    const existing = create(brain, { source });
    const plan = {
      planId: 'plan',
      projectId: 'p1',
      edges: [],
      nodes: [
        { id: 'a', title: 'a', source },
        { id: 'b', title: 'b', priority: 2 as const, source: { ...source, externalId: 'o/r#2' } },
      ],
    };
    const first = brain.compilePlan(BRAIN, plan);
    expect(first.jobIds.a).toBe(existing.id);
    expect(brain.getJob(BRAIN, existing.id).title).toBe('t');
    expect(brain.getJob(BRAIN, first.jobIds.b!)).toMatchObject({ priority: 2 });
    const second = brain.compilePlan(BRAIN, plan);
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(brain.listJobs(BRAIN)).toHaveLength(2);
  });

  it('dispatches by priority, then age', () => {
    const { brain } = setup();
    const low = create(brain, { priority: 4 });
    const normal = create(brain);
    const normalLater = create(brain, { priority: 3 });
    const urgent = create(brain, { priority: 0 });
    const state = brain.snapshot(BRAIN, { projectId: 'p1' });
    const lanes = ['1', '2', '3', '4'].map((id) => ({ ...state.lanes[0]!, id }));
    expect(dispatchTick({ ...state, lanes }).map((a) => a.jobId)).toEqual(
      [urgent, normal, normalLater, low].map((j) => j.id)
    );
  });

  it('round-trips the landing and the verified commits', () => {
    const { brain } = setup();
    const job = create(brain);
    brain.claimJob(LANE_A, job.id, { start: true });
    brain.completeJob(LANE_A, job.id, { summary: 's' });
    brain.recordGateResult(BRAIN, job.id, {
      pass: true,
      status: 'passed',
      headSha: 'h',
      baseSha: 'b',
    });
    brain.updateLanding(BRAIN, job.id, landing);
    expect(brain.getJob(BRAIN, job.id)).toMatchObject({
      state: 'done',
      landing,
      result: { verification: { headSha: 'h', baseSha: 'b' } },
    });
    const bad = { ...landing, state: 'x' as never };
    expect(() => brain.updateLanding(BRAIN, job.id, bad)).toThrow(/landing/);
  });

  it('requeues a done job only through requeueFactoryJob with an open landing', () => {
    const { brain } = setup();
    const job = doneFactoryJob(brain);
    expect(() => brain.requeueJob(BRAIN, job.id)).toThrow();
    const regated = brain.requeueFactoryJob(BRAIN, job.id, 'regate', 'x'.repeat(5_000));
    expect(regated).toMatchObject({
      state: 'ready',
      requeueReason: 'regate',
      laneId: null,
      result: null,
      attempts: 0,
    });
    expect(regated.reason).toHaveLength(4_000);
    // ci_red and regate are for done jobs only: a ready or held job is never released by them.
    brain.claimJob(LANE_A, job.id);
    expect(brain.getJob(BRAIN, job.id).requeueReason ?? null).toBeNull();
    expect(() => brain.requeueFactoryJob(BRAIN, job.id, 'ci_red')).toThrow();

    for (const state of ['landed', 'closed'] as const) {
      const other = create(brain);
      finish(brain, { role: 'lane', laneId: 'B', projectId: 'p1' }, other.id);
      brain.updateLanding(BRAIN, other.id, { ...landing, state });
      expect(() => brain.requeueFactoryJob(BRAIN, other.id, 'ci_red')).toThrow();
    }
    const noLanding = create(brain);
    finish(brain, { role: 'lane', laneId: 'B', projectId: 'p1' }, noLanding.id);
    expect(() => brain.requeueFactoryJob(BRAIN, noLanding.id, 'regate')).toThrow();
  });

  it('pulls a ready dependent back when its dependency is requeued', () => {
    const { brain } = setup();
    const job = create(brain);
    const dependent = create(brain, { dependsOn: [job.id] });
    finish(brain, LANE_A, job.id);
    brain.updateLanding(BRAIN, job.id, landing);
    expect(brain.getJob(BRAIN, dependent.id).state).toBe('ready');
    brain.requeueFactoryJob(BRAIN, job.id, 'ci_red');
    expect(brain.getJob(BRAIN, dependent.id).state).toBe('proposed');
  });

  it('counts ci_red attempts and hands the last one to a human', () => {
    const { brain } = setup();
    const job = doneFactoryJob(brain);
    for (const attempts of [1, 2]) {
      expect(brain.requeueFactoryJob(BRAIN, job.id, 'ci_red', 'log')).toMatchObject({
        state: 'ready',
        attempts,
      });
      finish(brain, LANE_A, job.id);
    }
    expect(brain.requeueFactoryJob(BRAIN, job.id, 'ci_red', 'still red')).toMatchObject({
      state: 'done',
      attempts: 3,
      landing: { state: 'needs_human', reason: 'still red' },
    });
  });

  it.each(['claimed', 'running', 'verifying'] as const)(
    'requeues an interrupted %s job',
    (held) => {
      const { brain } = setup();
      const job = create(brain);
      brain.claimJob(LANE_A, job.id, { start: held !== 'claimed' });
      if (held === 'verifying') brain.completeJob(LANE_A, job.id, { summary: 's' });
      expect(brain.requeueFactoryJob(BRAIN, job.id, 'interrupted')).toMatchObject({
        state: 'ready',
        requeueReason: 'interrupted',
        laneId: null,
        result: null,
        reason: null,
        attempts: 0,
      });
      expect(laneJob(brain)).toBeNull();
      expect(() => brain.requeueFactoryJob(BRAIN, job.id, 'interrupted')).toThrow();
    }
  );

  it('refuses a lane identity', () => {
    const { brain } = setup();
    const job = doneFactoryJob(brain);
    expect(() => brain.updateLanding(LANE_A, job.id, landing)).toThrow(/update_landing/);
    expect(() => brain.requeueFactoryJob(LANE_A, job.id, 'regate')).toThrow(/requeue_factory_job/);
  });
});

describe('factory migration', () => {
  it('upgrades a database written before the factory columns', () => {
    const file = `${tempDir()}/brain.sqlite`;
    const old = openNodeSqliteConnection(file);
    const before = MIGRATIONS.filter((m) => m.version <= 3);
    migrate(old, before);
    old.run(
      `INSERT INTO jobs (id, project_id, title, body, state, created_by_kind, created_by_id, created_at, updated_at)
       VALUES ('old', 'p1', 't', '', 'ready', 'brain', 'main', 1, 1)`
    );
    old.close();

    const store = SqliteBrainStore.open(file);
    const job = store.getJob('old')!;
    expect(job).toMatchObject({ title: 't', state: 'ready' });
    for (const key of ['priority', 'source', 'repo', 'baseBranch', 'landing', 'requeueReason'])
      expect(job).not.toHaveProperty(key);
    // The index backs up the Brain's dedupe: one live job per source.
    store.insertJob({ ...job, id: 'a', source });
    expect(() => store.insertJob({ ...job, id: 'b', source })).toThrow(/UNIQUE/);
    store.insertJob({ ...job, id: 'c', source, archivedAt: 2 });
    store.close();
  });

  it('refuses a corrupt landing on read', () => {
    const file = `${tempDir()}/brain.sqlite`;
    const store = SqliteBrainStore.open(file);
    const job = create(new Brain({ store }));
    const raw = openNodeSqliteConnection(file);
    raw.run(`UPDATE jobs SET landing_json = '{"state":"nope"}' WHERE id = ?`, [job.id]);
    raw.close();
    expect(() => store.getJob(job.id)).toThrow();
    store.close();
  });
});
