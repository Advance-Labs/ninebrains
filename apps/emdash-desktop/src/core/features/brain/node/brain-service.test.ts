import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@emdash/shared';
import { peek } from '@emdash/wire/state';
import { Brain, InMemoryBrainStore, type JobLanding } from '@ninebrains/brain-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyUsage } from '@core/features/exec-runs/api/node/types';
import type { LaneConfig } from '@core/features/lanes/api';
import { UNPRICED } from '@core/features/routing/api/profile';
import { factoryBudgetsSchema } from '../api/factory-budgets';
import { DEFAULT_FACTORY_STATE } from '../contributions/settings';
import {
  BrainService,
  USER_IDENTITY,
  type BrainLaneInfo,
  type BrainServiceDeps,
} from './brain-service';
import { FactoryBudgetGate } from './budgets';
import { APP_IDENTITY } from './dispatcher';
import { startBrainEndpoint } from './endpoint';

const services: BrainService[] = [];
afterEach(async () => {
  while (services.length > 0) await services.pop()!.dispose();
});

async function setup(
  extra: Partial<
    Pick<BrainServiceDeps, 'verification' | 'brainCliBin' | 'brain' | 'factory' | 'jobWorktrees'>
  > = {}
) {
  const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-service-')));
  const brain = extra.brain ?? new Brain({ store: new InMemoryBrainStore() });
  const endpoint = await startBrainEndpoint({ brain, onInternalError: () => {} });
  const lane: BrainLaneInfo = {
    laneId: 'lane-1',
    projectId: 'p1',
    provider: 'claude',
    taskId: 't1',
    conversationId: 'c1',
    asleep: false,
    sessionRunning: true,
    agent: { status: 'completed' },
    worktreePath: join(userDataDir, 'wt', 'lane-1'),
  };
  const writes: string[] = [];
  const stopped: string[] = [];
  const refresh = vi.fn();
  const supervisor = {
    run: vi.fn(),
    killAll: vi.fn(async () => {}),
    clearStop: vi.fn(),
    activeRunIds: [] as string[],
  };
  const service = new BrainService({
    brain,
    endpoint,
    userDataDir,
    brainMcp: { execPath: '/app/Ninebrains', binPath: '/app/brain-mcp/bin.mjs' },
    lanes: {
      list: () => [lane],
      sendInput: async (_id, data) => void writes.push(data),
      stop: async (laneId) => void stopped.push(laneId),
      setMode: async (laneId, mode) => {
        if (laneId !== lane.laneId) throw new Error('That lane no longer exists.');
        lane.mode = mode;
      },
      subscribe: () => () => {},
      refresh,
    },
    sessions: {
      projects: { get: async () => null },
      tasks: {
        createWorktreeTask: async () => ok(undefined),
        provision: async () => ok({ path: '/x' }),
      },
      conversations: { create: async () => {}, launch: async () => {}, stop: async () => {} },
      persistence: { load: async () => [], save: async () => {} },
      newId: () => 'b1',
      onError: () => {},
    },
    supervisor,
    onError: (context, error) => {
      throw new Error(`${context}: ${String(error)}`);
    },
    sleep: async () => {},
    dispatch: { intervalMs: 60_000, debounceMs: 1 },
    ...extra,
  });
  services.push(service);
  return { service, brain, endpoint, lane, writes, stopped, refresh, supervisor, userDataDir };
}

const laneConfig = (lane: BrainLaneInfo): LaneConfig => ({
  laneId: lane.laneId,
  projectId: lane.projectId,
  taskId: lane.taskId,
  conversationId: lane.conversationId,
  provider: lane.provider,
  model: null,
  accountLabel: null,
  browserId: 'lane-lane-1',
  asleep: false,
  conversationReady: true,
});

const LANDING: JobLanding = {
  state: 'ci_pending',
  tier: 'standard',
  repo: 'o/r',
  branch: 'factory/j',
  baseBranch: 'main',
  prNumber: 1,
  prHeadSha: 'a',
  ci: 'green',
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

describe('BrainService', () => {
  it('resumes a paused factory only after presence, and publishes the reasons', async () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    let state = DEFAULT_FACTORY_STATE;
    const gate = new FactoryBudgetGate({
      brain,
      budgets: async () => factoryBudgetsSchema.parse({}),
      state: { get: async () => state, set: async (next) => void (state = next) },
      freeDiskGb: async () => 100,
    });
    await gate.pause('budget', 'disk is low\nover the dollar cap');
    const confirmPresence = vi.fn(async () => false);
    const { service } = await setup({ brain, factory: { gate, confirmPresence } });
    service.start();
    await vi.waitFor(() =>
      expect(peek(service.views.dispatcher).factoryPause).toEqual({
        reasons: ['disk is low', 'over the dollar cap'],
        source: 'budget',
      })
    );

    expect(await service.resumeFactory()).toMatchObject({
      success: false,
      error: { type: 'forbidden' },
    });
    expect(state.pause.paused).toBe(true);

    confirmPresence.mockResolvedValue(true);
    expect(await service.resumeFactory()).toEqual({ success: true, data: undefined });
    expect(state.pause.paused).toBe(false);
    await vi.waitFor(() => expect(peek(service.views.dispatcher).factoryPause).toBeNull());
  });

  it('counts factory PRs opened and merged unchanged, whatever became of the job', async () => {
    const { service, brain } = await setup();
    const add = (n: number, over: Partial<JobLanding> | null) => {
      const job = brain.createJob(USER_IDENTITY, {
        projectId: 'p1',
        title: `job ${n}`,
        source: {
          kind: 'github-issue',
          externalId: `o/r#${n}`,
          url: `https://github.com/o/r/issues/${n}`,
          trusted: true,
          trustedLabelAt: 1,
          trustedContentHash: 'x',
        },
      });
      if (over) brain.updateLanding(APP_IDENTITY, job.id, { ...LANDING, prNumber: n, ...over });
      return job.id;
    };
    add(1, { state: 'landed', mergedTreeMatches: true });
    add(2, { state: 'landed', mergedTreeMatches: true });
    add(3, { state: 'landed', mergedTreeMatches: false });
    add(4, { state: 'ready' });
    add(5, { prNumber: null });
    add(6, null);

    expect(service.factoryStats()).toEqual({
      success: true,
      data: { opened: 4, mergedUnchanged: 2 },
    });
  });

  it('syncs intake once the Pause is cleared, and not without presence', async () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    let state = DEFAULT_FACTORY_STATE;
    const gate = new FactoryBudgetGate({
      brain,
      budgets: async () => factoryBudgetsSchema.parse({}),
      state: { get: async () => state, set: async (next) => void (state = next) },
      freeDiskGb: async () => 100,
    });
    let present = false;
    const pausedAtSync: boolean[] = [];
    const { service } = await setup({
      brain,
      factory: {
        gate,
        confirmPresence: async () => present,
        onResume: async () => void pausedAtSync.push(state.pause.paused),
      },
    });
    await service.pauseFactory('stop');
    await service.resumeFactory();
    expect(pausedAtSync).toEqual([]);
    present = true;
    expect(await service.resumeFactory()).toMatchObject({ success: true });
    expect(pausedAtSync).toEqual([false]);
  });

  it('leaves the question and the host to resumeWithHost, and says when the host is silent', async () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    let state = DEFAULT_FACTORY_STATE;
    const gate = new FactoryBudgetGate({
      brain,
      budgets: async () => factoryBudgetsSchema.parse({}),
      state: { get: async () => state, set: async (next) => void (state = next) },
      freeDiskGb: async () => 100,
    });
    let answer: 'refused' | 'resumed' | 'host_unanswered' = 'refused';
    const confirmPresence = vi.fn(async () => true);
    const onResume = vi.fn(async () => {});
    const { service } = await setup({
      brain,
      factory: {
        gate,
        confirmPresence,
        onResume,
        resumeWithHost: async (_reason, resumeHere) => {
          if (answer !== 'refused') await resumeHere();
          return answer;
        },
      },
    });
    await gate.pause('host', 'phone');
    expect(await service.resumeFactory()).toMatchObject({ error: { type: 'forbidden' } });
    expect(state.pause.paused).toBe(true);
    expect(onResume).not.toHaveBeenCalled();

    answer = 'host_unanswered';
    expect(await service.resumeFactory()).toMatchObject({ error: { type: 'unavailable' } });
    expect(state.pause.paused).toBe(false);
    answer = 'resumed';
    expect(await service.resumeFactory()).toMatchObject({ success: true });
    expect(onResume).toHaveBeenCalledTimes(2);
    expect(confirmPresence).not.toHaveBeenCalled();
  });

  it('pauses the factory without presence, across a restart, holding only factory jobs', async () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    let state = DEFAULT_FACTORY_STATE;
    const newGate = () =>
      new FactoryBudgetGate({
        brain,
        budgets: async () => factoryBudgetsSchema.parse({}),
        state: { get: async () => state, set: async (next) => void (state = next) },
        freeDiskGb: async () => 100,
      });
    const confirmPresence = vi.fn(async () => true);
    const first = await setup({ brain, factory: { gate: newGate(), confirmPresence } });
    expect(await first.service.pauseFactory('back on Monday')).toEqual({
      success: true,
      data: undefined,
    });
    expect(confirmPresence).not.toHaveBeenCalled();

    const job = brain.createJob(APP_IDENTITY, {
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
    const own = brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'mine' });
    const { service } = await setup({ brain, factory: { gate: newGate(), confirmPresence } });
    service.start();
    await vi.waitFor(() =>
      expect(peek(service.views.dispatcher).factoryPause).toEqual({
        reasons: ['back on Monday'],
        source: 'user',
      })
    );
    await vi.waitFor(() => expect(brain.getJob(APP_IDENTITY, own.id).laneId).toBe('lane-1'));
    expect(brain.getJob(APP_IDENTITY, job.id).state).toBe('ready');
  });

  it('counts a factory job’s run cost toward the day, priced by its profile', async () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    let state = DEFAULT_FACTORY_STATE;
    const gate = new FactoryBudgetGate({
      brain,
      budgets: async () => factoryBudgetsSchema.parse({}),
      state: { get: async () => state, set: async (next) => void (state = next) },
      freeDiskGb: async () => 100,
    });
    const priceOf = () => ({ ...UNPRICED, inPerMTok: 3, outPerMTok: 15 });
    const { service } = await setup({
      brain,
      factory: { gate, priceOf, confirmPresence: async () => false },
    });
    const own = brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'mine' });
    const factory = brain.createJob(APP_IDENTITY, {
      projectId: 'p1',
      title: 'factory',
      source: {
        kind: 'github-issue',
        externalId: 'o/r#1',
        url: 'https://github.com/o/r/issues/1',
        trusted: true,
        trustedLabelAt: 1,
        trustedContentHash: 'hash',
      },
    });
    const result = {
      usage: { ...emptyUsage(), inputTokens: 1_000_000 },
      costUsd: 9,
    };

    expect(brain.store.getJob(factory.id)?.source).toBeTruthy();
    await service.recordRunSpend(own.id, undefined, result);
    expect(state.spend.usd).toBe(0);
    await service.recordRunSpend(factory.id, 'p1', result);
    expect(state.spend.usd).toBe(3);
    await service.recordRunSpend(factory.id, undefined, result);
    expect(state.spend.usd).toBe(12);
  });

  it('persists a lane run mode through the lanes port before the dispatcher uses it', async () => {
    const { service, lane } = await setup();
    service.start();
    expect(await service.setLaneMode('lane-1', 'unattended')).toEqual({
      success: true,
      data: undefined,
    });
    expect(lane.mode).toBe('unattended');
    expect(service.dispatcher.modeOf('lane-1')).toBe('unattended');
    expect(peek(service.views.dispatcher).unattendedBudgets).toMatchObject({
      wallClockMs: 1_800_000,
    });

    const missing = await service.setLaneMode('gone', 'unattended');
    expect(missing).toMatchObject({ success: false, error: { type: 'not-found' } });
    expect(service.dispatcher.modeOf('gone')).toBe('attended');
  });

  it('constructs, starts and serves the overview before any lane has launched', async () => {
    const { service } = await setup();
    service.start();
    expect(peek(service.views.dispatcher)).toMatchObject({ paused: false, stopLatched: false });
  });

  // `gatesConnected: false` renders a "gates off" badge that tells the user finished work is
  // unverified. External verification is how the desktop composition root wires gates, so
  // deriving the flag from `gateRunner` alone showed that warning on every shipped build.
  it('reports gates connected when the gates slice owns verification externally', async () => {
    const { service } = await setup({ verification: 'external' });
    service.start();
    expect(peek(service.views.dispatcher)).toMatchObject({ gatesConnected: true });
  });

  it('reports gates disconnected when neither owner is wired', async () => {
    const { service } = await setup();
    service.start();
    expect(peek(service.views.dispatcher)).toMatchObject({ gatesConnected: false });
  });

  it('launches a lane with a token, dispatches a job into it, and releases the launch', async () => {
    const { service, brain, endpoint, lane, writes, refresh, userDataDir } = await setup();
    service.start();
    const port = service.laneBrainPort();
    const launch = port.resolveLaunch(laneConfig(lane), {
      extraArgs: [],
      autoApprove: false,
      cwd: lane.worktreePath!,
    });
    expect(launch.extraArgs[0]).toMatch(/^--mcp-config=/);
    expect(endpoint.liveTokens()).toBe(1);

    const job = brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'Ship it' });
    const [record] = await service.dispatcher.tick();
    expect(record).toMatchObject({ jobId: job.id, laneId: 'lane-1', outcome: 'pasted' });
    expect(writes[0]).toContain(`Brain job ${job.id}: Ship it`);
    expect(writes[1]).toBe('\r');
    expect(port.override('lane-1')).toEqual({ job: undefined, activeJobId: job.id });
    expect(refresh).toHaveBeenCalled();

    port.releaseLaunch('lane-1');
    expect(endpoint.liveTokens()).toBe(0);
    expect(existsSync(join(userDataDir, 'ninebrains', 'lanes', 'lane-1'))).toBe(false);
  });

  it('STOP latches dispatch, kills runs and stops the dispatched attended lane', async () => {
    const { service, brain, stopped, supervisor } = await setup();
    service.start();
    brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'Work' });
    await service.dispatcher.tick();

    const result = await service.stopAll();
    expect(result).toMatchObject({ success: true, data: { stoppedLanes: 1 } });
    expect(supervisor.killAll).toHaveBeenCalledOnce();
    expect(stopped).toEqual(['lane-1']);
    expect(peek(service.views.dispatcher).stopLatched).toBe(true);
    expect(service.setDispatcherPaused(false).success).toBe(false);

    expect(service.clearStop().success).toBe(true);
    expect(supervisor.clearStop).toHaveBeenCalledOnce();
    expect(service.dispatcher.state).toMatchObject({ paused: false, stopLatched: false });
  });

  it('STOP requeues the job a dispatched lane held, even though the lane port never reports an exit', async () => {
    const { service, brain } = await setup();
    service.start();
    const job = brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'Work' });
    await service.dispatcher.tick();
    // The fake `lanes.stop` port below (see `setup()`) only records the call; it never fires a
    // terminal-exit event, a hook, or any other signal back into the Brain. If STOP's requeue
    // depended on one of those to arrive, this job would stay `running` forever.
    expect(brain.getJob(APP_IDENTITY, job.id).state).toBe('running');

    await service.stopAll();

    // Like a manual requeue, a STOP requeue hands back a clean job: a fresh attempt budget and
    // no leftover reason or result (T42). Intended, not incidental, so it is pinned here.
    expect(brain.getJob(APP_IDENTITY, job.id)).toMatchObject({
      state: 'ready',
      laneId: null,
      attempts: 0,
      reason: null,
      result: null,
    });
  });

  it('STOP requeues a claimed-but-not-yet-running job too', async () => {
    const { service, brain } = await setup();
    service.start();
    await service.dispatcher.tick(); // registers the lane with the Brain, no job to dispatch yet
    // Claimed directly (bypassing the dispatcher paste/startRun flow) to catch the job mid-flight,
    // the way STOP can see it: assigned to the lane, but not yet running.
    const job = brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'Work' });
    brain.assignJob(APP_IDENTITY, job.id, 'lane-1');
    expect(brain.getJob(APP_IDENTITY, job.id).state).toBe('claimed');

    await service.stopAll();

    expect(brain.getJob(APP_IDENTITY, job.id)).toMatchObject({ state: 'ready', laneId: null });
  });

  it('STOP leaves an attended slot lane running a factory job, and its attempts, alone', async () => {
    const { service, brain, stopped } = await setup({
      jobWorktrees: {
        provision: () => new Promise(() => {}),
        reap: async () => {},
        roots: () => [],
        slotDir: '/nowhere',
      },
    });
    await service.dispatcher.tick(); // registers the lane
    const job = brain.createJob(APP_IDENTITY, {
      projectId: 'p1',
      title: 'Work',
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
    brain.startRun(APP_IDENTITY, {
      jobId: brain.assignJob(APP_IDENTITY, job.id, 'lane-1').id,
      laneId: 'lane-1',
      mode: 'unattended',
    });
    const failed = vi.spyOn(brain, 'failJob');

    expect(await service.stopAll()).toMatchObject({ data: { stoppedLanes: 0 } });
    expect(stopped).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
    expect(brain.getJob(APP_IDENTITY, job.id).state).toBe('running');
  });

  it('T37 Clear STOP keeps a pause the user set before STOP', async () => {
    const { service, brain } = await setup();
    service.start();
    expect(service.setDispatcherPaused(true).success).toBe(true);
    await service.stopAll();
    expect(service.clearStop().success).toBe(true);
    expect(service.dispatcher.state).toMatchObject({ paused: true, stopLatched: false });
    brain.createJob(APP_IDENTITY, { projectId: 'p1', title: 'Work' });
    expect(await service.dispatcher.tick()).toEqual([]);
  });
});

describe('cliCommand (Brain TUI launch line)', () => {
  const builtCli = () => {
    const bin = join(mkdtempSync(join(tmpdir(), 'nb-cli-')), 'bin.mjs');
    writeFileSync(bin, '');
    return bin;
  };

  it('refuses when the CLI is not built, instead of typing a line that fails in the terminal', async () => {
    const { service } = await setup({ brainCliBin: '/nowhere/brain-cli/bin.mjs' });
    const result = service.cliCommand('p1');
    expect(result.success ? 'ok' : result.error.type).toBe('unavailable');
  });

  it('refuses a project id with control characters, which would act outside the quoting', async () => {
    const { service } = await setup({ brainCliBin: builtCli() });
    const result = service.cliCommand('p1\u0003');
    expect(result.success ? 'ok' : result.error.type).toBe('invalid');
  });

  it('builds the quoted line for a built CLI and a plain id', async () => {
    const { service } = await setup({ brainCliBin: builtCli() });
    const result = service.cliCommand('p1');
    expect(result.success && result.data.commandLine).toContain('NINEBRAINS_PROJECT=p1');
  });
});
