import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { Brain, InMemoryBrainStore } from '@ninebrains/brain-core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecRunResult, ExecRunSpec } from '@core/features/exec-runs/api/node/types';
import type { JobWorktreeProvisioner } from '@core/features/landing/api';
import { APP_IDENTITY, Dispatcher, type DispatchLane } from './dispatcher';
import { FactoryRunner } from './unattended';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'nb-factory-')));
const worktree = join(root, 'wt');
const slotDir = join(root, 'slots');
mkdirSync(worktree, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  rmSync(slotDir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const lane: DispatchLane = {
  laneId: 'lane-A',
  projectId: 'p1',
  provider: 'claude',
  sessionRunning: false,
  asleep: false,
  worktreePath: '/hand/made/lane',
};

const result = (ok_: boolean, reason: ExecRunResult['reason']) =>
  ({ ok: ok_, reason, exitCode: ok_ ? 0 : null }) as ExecRunResult;

function setup() {
  const brain = new Brain({ store: new InMemoryBrainStore() });
  brain.upsertLane(APP_IDENTITY, {
    id: 'lane-A',
    projectId: 'p1',
    provider: 'claude',
    status: 'idle',
  });
  const created = brain.createJob(APP_IDENTITY, {
    projectId: 'p1',
    title: 't',
    repo: 'o/r',
    source: {
      kind: 'manual',
      externalId: 'o/r#1',
      url: null,
      trusted: true,
      trustedLabelAt: null,
      trustedContentHash: null,
    },
  });
  const job = brain.assignJob(APP_IDENTITY, created.id, 'lane-A');
  const runs: Array<{ spec: ExecRunSpec; end(r: ExecRunResult): void }> = [];
  const supervisor = {
    run: (spec: ExecRunSpec, opts?: { signal?: AbortSignal }) =>
      new Promise<ExecRunResult>((resolve) => {
        runs.push({ spec, end: resolve });
        opts?.signal?.addEventListener('abort', () => resolve(result(false, 'cancelled')));
      }),
  };
  const reap = vi.fn(async () => undefined);
  const onResult = vi.fn(async () => undefined);
  const make = (worktrees: JobWorktreeProvisioner) =>
    new FactoryRunner({
      brain,
      supervisor,
      endpoint: { url: 'http://x', mint: () => 'tok', revoke: () => true },
      brainMcp: { execPath: process.execPath, binPath: '/bin/brain-mcp' },
      pack: async () => undefined,
      siblingWorktrees: () => ['/hand/made/lane', worktree],
      slotDir,
      worktrees,
      onResult,
    });
  const runner = make({
    provision: async () => ok({ taskId: 't', worktreePath: worktree, branch: `factory/${job.id}` }),
    reap,
  });
  const get = () => brain.getJob(APP_IDENTITY, job.id);
  return { brain, job, runs, runner, make, reap, get, onResult };
}

const started = async (f: ReturnType<typeof setup>, n = 1) => {
  await vi.advanceTimersByTimeAsync(0);
  expect(f.runs).toHaveLength(n);
};

describe('factory runs', () => {
  it('runs in the job worktree, not the lane slot, and denies the slot', async () => {
    const f = setup();
    const done = f.runner.run(lane, f.job);
    await started(f);
    expect(f.runs[0]!.spec.cwd).toBe(worktree);
    expect(f.runs[0]!.spec.siblingWorktrees).toEqual(['/hand/made/lane']);
    f.runs[0]!.end(result(false, 'agent-error'));
    await done;
    expect(f.get().state).toBe('failed');
    // The daily dollar budget (J-02) hears of worktree runs too.
    expect(f.onResult).toHaveBeenCalledWith(f.job.id, undefined, expect.anything());
  });

  it('does not time out while a gate process of the job waits for a slot', async () => {
    const f = setup();
    void f.runner.run(lane, f.job);
    await started(f);
    mkdirSync(join(slotDir, 'waiting'), { recursive: true });
    const entry = join(slotDir, 'waiting', 'x');
    writeFileSync(entry, JSON.stringify({ pid: process.pid, cwd: worktree }));
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    expect(f.get().state).toBe('running');
    rmSync(entry);
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(f.get()).toMatchObject({ state: 'failed', reason: expect.stringContaining('wall') });
  });

  it('requeues a run that failed across a sleep, without counting a block', async () => {
    const f = setup();
    const done = f.runner.run(lane, f.job);
    await started(f);
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(10_000);
    f.runs[0]!.end(result(false, 'agent-error'));
    await done;
    expect(f.get()).toMatchObject({ state: 'ready', requeueReason: 'interrupted', attempts: 0 });
  });

  it('attempts a job once per retry delay while the disk is below the floor', async () => {
    const f = setup();
    f.brain.releaseJob(APP_IDENTITY, f.job.id);
    const provision = vi.fn(async () => err('disk_floor' as const));
    const runner = f.make({ provision, reap: f.reap });
    const dispatcher = new Dispatcher(
      {
        brain: f.brain,
        lanes: () => [{ ...lane, mode: 'unattended' }],
        paste: async () => 'not-ready',
        runUnattended: (l, j) => runner.run(l, j),
        isFactory: () => true,
        onError: () => {},
      },
      { debounceMs: 50 }
    );
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(provision).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(provision).toHaveBeenCalledTimes(2);
    dispatcher.dispose();
    await runner.dispose();
  });

  it('requeues a job whose provisioning failed across a sleep', async () => {
    const f = setup();
    const runner = f.make({
      provision: async () => {
        vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
        return err('failed' as const);
      },
      reap: f.reap,
    });
    await runner.run(lane, f.job);
    expect(f.get()).toMatchObject({ state: 'ready', requeueReason: 'interrupted', attempts: 0 });
  });

  it('gives a job back when STOP lands while it is provisioning', async () => {
    const f = setup();
    const done = f.runner.run(lane, f.job);
    f.runner.stop();
    await done;
    expect(f.runs).toHaveLength(0);
    expect(f.get().state).toBe('ready');
  });

  it('kills its run on quit and requeues the job as interrupted', async () => {
    const f = setup();
    void f.runner.run(lane, f.job);
    await started(f);
    await f.runner.dispose();
    expect(f.get()).toMatchObject({ state: 'ready', requeueReason: 'interrupted' });
  });

  it('requeues jobs a dead app left held, on start', () => {
    const f = setup();
    f.brain.startRun(APP_IDENTITY, { jobId: f.job.id, laneId: 'lane-A', mode: 'unattended' });
    f.runner.start();
    expect(f.get()).toMatchObject({ state: 'ready', requeueReason: 'interrupted' });
  });

  it('runs again in the same worktree when the gates send the job back', async () => {
    const f = setup();
    const done = f.runner.run(lane, f.job);
    await started(f);
    const me = { role: 'lane', laneId: 'lane-A', projectId: 'p1' } as const;
    f.brain.completeJob(me, f.job.id, { summary: 's' });
    f.runs[0]!.end(result(true, 'completed'));
    await vi.advanceTimersByTimeAsync(0);
    f.brain.recordGateResult(APP_IDENTITY, f.job.id, { pass: false, feedback: 'tests failed' });
    await started(f, 2);
    expect(f.runs[1]!.spec.prompt).toContain('read_inbox');
    expect(f.runs[1]!.spec.prompt).toContain('Commit all your work');
    f.brain.completeJob(me, f.job.id, { summary: 's' });
    f.runs[1]!.end(result(true, 'completed'));
    await vi.advanceTimersByTimeAsync(0);
    f.brain.recordGateResult(APP_IDENTITY, f.job.id, { pass: true });
    await done;
    expect(f.get().state).toBe('done');
  });

  it('gives a job back when STOP lands while the gates run, and ignores their verdict', async () => {
    const f = setup();
    const done = f.runner.run(lane, f.job);
    await started(f);
    const me = { role: 'lane', laneId: 'lane-A', projectId: 'p1' } as const;
    f.brain.completeJob(me, f.job.id, { summary: 's' });
    f.runs[0]!.end(result(true, 'completed'));
    await vi.advanceTimersByTimeAsync(0);
    f.runner.stop();
    await done;
    expect(f.get()).toMatchObject({ state: 'ready', requeueReason: 'interrupted', attempts: 0 });
    expect(() => f.brain.recordGateResult(APP_IDENTITY, f.job.id, { pass: false })).toThrow();
    expect(f.get()).toMatchObject({ state: 'ready', attempts: 0 });
  });

  it('reaps the worktree once the pull request has landed', () => {
    const f = setup();
    f.runner.start();
    f.brain.updateLanding(APP_IDENTITY, f.job.id, {
      state: 'landed',
      tier: 'standard',
      repo: 'o/r',
      branch: `factory/${f.job.id}`,
      baseBranch: 'main',
      prNumber: 1,
      prHeadSha: null,
      ci: 'green',
      mergeable: true,
      lastFactoryPushSha: null,
      baseSyncSha: null,
      mergedSha: null,
      mergedHeadSha: null,
      mergedTreeMatches: null,
      mergedBy: null,
      mergedAt: null,
      reason: null,
      updatedAt: 1,
    });
    expect(f.reap).toHaveBeenCalledWith(f.job.id);
  });
});
