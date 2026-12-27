import { deriveFleetGroup, type FleetInput } from '@emdash/core/runtimes/factory/api';
import { peek } from '@emdash/wire/state';
import { Brain, InMemoryBrainStore, type Job, type JobLanding } from '@ninebrains/brain-core';
import { describe, expect, it, vi } from 'vitest';
import { localFleetInput } from '../api/schemas';
import {
  LocalSignalsService,
  stuckJobs,
  type BlockedJob,
  type ConversationRow,
} from './local-signals-service';
import type { WorkingSession } from './stall-watchdog';

const MIN = 60_000;

function setup() {
  const state = {
    now: 0,
    rows: [] as ConversationRow[],
    sessions: [] as WorkingSession[],
    permissions: [] as string[],
    focused: false,
    blocked: [] as BlockedJob[],
  };
  const publish = vi.fn();
  const service = new LocalSignalsService({
    now: () => state.now,
    loadConversations: async () => state.rows,
    localSessions: () => state.sessions,
    pendingPermissionIds: () => state.permissions,
    hasLiveChild: async () => false,
    blockedJobs: () => state.blocked,
    isAppFocused: () => state.focused,
    publish,
    onError: (error) => {
      throw error;
    },
  });
  /** Ticks every 30 s, as a running machine would. */
  const runUntil = async (end: number) => {
    while (state.now < end) {
      state.now = Math.min(end, state.now + 30_000);
      await service.tick();
    }
  };
  return { state, service, publish, runUntil };
}

const row = (status: ConversationRow['status'], id = 'c1', taskId = 't1'): ConversationRow => ({
  conversationId: id,
  taskId,
  projectId: 'p1',
  taskName: 'Fix login',
  status,
});

function group(service: LocalSignalsService, status: ConversationRow['status']) {
  const input: FleetInput = {
    ...localFleetInput(peek(service.tasks)['t1']),
    now: 0,
    previousGroup: null,
    receivedAt: null,
    job: null,
    landing: null,
    agent: { status, notificationType: null, seen: false },
  };
  return deriveFleetGroup(input)?.group;
}

describe('LocalSignalsService', () => {
  it('moves a silent session to first-window at 15 min and Needs you at 30, notifying once', async () => {
    const { state, service, publish, runUntil } = setup();
    state.rows = [row('working')];
    state.sessions = [{ conversationId: 'c1' }];
    await service.tick();

    await runUntil(15 * MIN);
    expect(peek(service.tasks)['t1']?.stall).toBe('first');
    expect(group(service, 'working')).toBe('working');
    expect(publish).not.toHaveBeenCalled();

    await runUntil(40 * MIN);
    expect(group(service, 'working')).toBe('needs_you');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0]).toMatchObject({
      kind: 'mission-control.needs-you',
      body: 'Your agent has stalled',
      target: { kind: 'task', projectId: 'p1', taskId: 't1', conversationId: 'c1' },
    });
  });

  it('names the stalled conversations of a task, not its healthy ones', async () => {
    const { state, service, runUntil } = setup();
    state.rows = [row('working', 'healthy'), row('working', 'late'), row('working', 'stalled')];
    // `healthy` is not watched; `late` starts 15 minutes after `stalled`.
    state.sessions = [{ conversationId: 'stalled' }];
    await service.tick();
    await runUntil(15 * MIN);
    state.sessions = [{ conversationId: 'late' }, { conversationId: 'stalled' }];
    expect(peek(service.tasks)['t1']).toMatchObject({
      stall: 'first',
      stalledConversationIds: ['stalled'],
    });

    // `late` is only in its first window, so the row's second-window stall is not its.
    await runUntil(31 * MIN);
    expect(peek(service.tasks)['t1']).toMatchObject({
      stall: 'second',
      stalledConversationIds: ['stalled'],
    });
  });

  it('does not watch a session that is not local', async () => {
    const { state, service, runUntil } = setup();
    state.rows = [row('working')];
    await runUntil(40 * MIN);
    expect(peek(service.tasks)).toEqual({});
  });

  it('raises nothing after an hour asleep, even without a resume event', async () => {
    const { state, service, runUntil } = setup();
    state.rows = [row('working')];
    state.sessions = [{ conversationId: 'c1' }];
    await runUntil(MIN);
    state.now += 60 * MIN;
    await service.tick();
    expect(peek(service.tasks)).toEqual({});
  });

  it('holds a pending ACP permission in Needs you until it is answered', async () => {
    const { state, service, publish } = setup();
    await service.tick();
    // The ACP status bridge holds the row at `awaiting-input` while a permission is pending, and
    // moves it back to `working` once it is answered mid-turn (agent-status-transition.ts).
    const ask = async () => {
      state.rows = [row('awaiting-input')];
      state.permissions = ['c1'];
      state.now += MIN;
      await service.tick();
      await service.tick();
      expect(group(service, 'awaiting-input')).toBe('needs_you');
    };
    await ask();
    expect(publish).toHaveBeenCalledTimes(1);

    state.rows = [row('working')];
    state.permissions = [];
    await service.tick();
    expect(peek(service.tasks)).toEqual({});

    await ask();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('notifies once per entry and again after the row has left', async () => {
    const { state, service, publish } = setup();
    await service.tick();
    state.rows = [row('error')];
    await service.tick();
    await service.tick();
    state.rows = [row('working')];
    await service.tick();
    state.rows = [row('awaiting-input')];
    await service.tick();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('notifies a blocked job once per task, and not for the task on screen', async () => {
    const { state, service, publish } = setup();
    await service.tick();
    const job = (taskId: string): BlockedJob => ({
      taskId,
      projectId: 'p1',
      conversationId: `c-${taskId}`,
      title: 'Ship it',
    });
    state.focused = true;
    service.setFocusedTask('t2');
    state.rows = [row('error')];
    state.blocked = [job('t1'), job('t2'), job('t3')];
    await service.tick();
    await service.tick();
    expect(publish.mock.calls.map(([n]) => [n.target.taskId, n.body])).toEqual([
      ['t1', 'Your agent hit an error'],
      ['t3', 'A job is blocked'],
    ]);
  });

  it('notifies once for a factory job that needs a human, on its own Task', async () => {
    const APP = { role: 'brain', brainId: 'app' } as const;
    const brain = new Brain({ store: new InMemoryBrainStore() });
    const factory = (n: number, over: Partial<Job>): Job => ({
      ...brain.createJob(APP, { projectId: 'p1', title: `Factory ${n}` }),
      source: {
        kind: 'manual',
        externalId: `m${n}`,
        url: null,
        trusted: true,
        trustedLabelAt: 1,
        trustedContentHash: 'x',
      },
      laneId: 'A',
      ...over,
    });
    const landing = (state: JobLanding['state']): JobLanding => ({
      state,
      tier: 'low',
      repo: 'o/r',
      branch: 'factory/j',
      baseBranch: 'main',
      prNumber: 1,
      prHeadSha: null,
      ci: 'red',
      mergeable: null,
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
    const { state, service, publish } = setup();
    // Both factory jobs sit on a lane whose attended task is t1; neither works there.
    const lane = { projectId: 'p1', taskId: 't1', conversationId: 'c1' };
    const pr = factory(1, { state: 'done', landing: landing('ci_pending') });
    const noWorktree = factory(2, { state: 'ready' });
    const tick = async (...jobs: Job[]) => {
      state.blocked = stuckJobs(jobs, () => lane);
      await service.tick();
    };
    await tick(pr, noWorktree);

    const stuck = { ...pr, landing: landing('needs_human') };
    await tick(stuck, { ...noWorktree, state: 'blocked' });
    await tick(stuck, { ...noWorktree, state: 'blocked' });
    expect(publish.mock.calls.map(([n]) => [n.groupKey, n.title, n.body, n.target])).toEqual([
      [
        `needs-you:job:${pr.id}`,
        'Factory 1',
        'A pull request needs you',
        { kind: 'task', projectId: 'p1', taskId: `factory-${pr.id}` },
      ],
      [`needs-you:job:${noWorktree.id}`, 'Factory 2', 'A job is blocked', { kind: 'none' }],
    ]);
    for (const [n] of publish.mock.calls) expect(n.source).toEqual({ kind: 'app' });

    await tick(pr);
    await tick(stuck);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('leaves the user’s own jobs as they were: blocked only, on the lane’s task', () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    const own = brain.createJob({ role: 'brain', brainId: 'app' }, { projectId: 'p1', title: 'x' });
    const lane = { projectId: 'p1', taskId: 't1', conversationId: 'c1' };
    const jobs: Job[] = [
      { ...own, laneId: 'A', state: 'blocked' },
      { ...own, laneId: 'A', state: 'failed' },
      { ...own, laneId: null, state: 'blocked' },
    ];
    expect(stuckJobs(jobs, (id) => (id === 'A' ? lane : undefined))).toEqual([
      { ...lane, title: 'x' },
    ]);
  });

  it('raises nothing for a finished turn or an idle prompt', async () => {
    const { state, service, publish } = setup();
    await service.tick();
    service.onAgentEvent({
      type: 'notification',
      conversationId: 'c2',
      projectId: 'p1',
      taskId: 't2',
      timestamp: 1,
      payload: { notificationType: 'idle_prompt' },
    });
    state.rows = [row('completed'), row('awaiting-input', 'c2', 't2')];
    await service.tick();
    expect(publish).not.toHaveBeenCalled();
  });

  it('is quiet for the focused task and for what waited before the app started', async () => {
    const { state, service, publish } = setup();
    state.rows = [row('error', 'c0', 't0')];
    await service.tick();
    state.focused = true;
    service.setFocusedTask('t1');
    state.rows = [...state.rows, row('error')];
    await service.tick();
    expect(publish).not.toHaveBeenCalled();
  });
});
