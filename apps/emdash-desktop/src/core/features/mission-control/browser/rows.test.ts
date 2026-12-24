import { Brain, InMemoryBrainStore, type Job } from '@ninebrains/brain-core';
import { describe, expect, it } from 'vitest';
import { jobView } from '@core/features/brain/api/job-view';
import {
  buildMissionRows,
  digestLines,
  groupRows,
  type MissionConversation,
  type MissionInput,
  type MissionJob,
  type RowMemory,
} from './rows';

const NOW = 1_000_000;

const conversation = (over: Partial<MissionConversation> = {}): MissionConversation => ({
  id: 'c1',
  status: 'working',
  seen: true,
  notificationType: null,
  isAcp: false,
  lastInteractedAt: 500,
  ...over,
});

const task = (id: string, ...conversations: MissionConversation[]) => ({
  id,
  projectId: 'p1',
  name: `Task ${id}`,
  conversations,
});

const job = (over: Partial<MissionJob> = {}): MissionJob => ({
  id: 'j1',
  projectId: 'p1',
  title: 'Fix it',
  state: 'running',
  reason: null,
  updatedAt: 100,
  taskId: null,
  proposed: false,
  landing: null,
  ...over,
});

const build = (input: Partial<MissionInput>, memory: RowMemory = new Map(), now = NOW) =>
  buildMissionRows(
    { tasks: [], jobs: [], stalls: new Map(), escalations: new Map(), ...input },
    memory,
    now
  );

const only = (input: Partial<MissionInput>) => {
  const rows = build(input);
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

const agent = (over: Partial<MissionConversation>) =>
  only({ tasks: [task('t1', conversation(over))] });

describe('mission control rows', () => {
  it.each([
    ['permission_prompt', 'needs_you', 'waiting for permission'],
    ['elicitation_dialog', 'needs_you', 'has a question'],
    [null, 'needs_you', 'waiting for input'],
    ['idle_prompt', 'ready_for_review', 'your turn'],
  ])('awaiting-input with %s', (notificationType, group, activity) => {
    const row = agent({ status: 'awaiting-input', notificationType, seen: false });
    expect([row.group, row.activity]).toEqual([group, activity]);
  });

  it('treats a finished turn as your turn until seen, then done', () => {
    expect(agent({ status: 'completed', seen: false }).group).toBe('ready_for_review');
    const seen = agent({ status: 'completed', seen: true });
    expect([seen.group, seen.signal]).toEqual(['done', 'live']);
    expect(agent({ status: 'awaiting-input', notificationType: 'idle_prompt' }).group).toBe('done');
  });

  it('puts errors and second-window stalls in Needs you, not first-window stalls', () => {
    expect(agent({ status: 'error' }).group).toBe('needs_you');
    const tasks = [task('t1', conversation())];
    expect(only({ tasks, stalls: new Map([['t1', 'second']]) }).group).toBe('needs_you');
    expect(only({ tasks, stalls: new Map([['t1', 'first']]) }).group).toBe('working');
  });

  it('puts a row with an open permission escalation in Needs you', () => {
    const escalations: MissionInput['escalations'] = new Map([
      ['t1', [{ kind: 'permission', state: 'open', urgency: 'normal' }]],
    ]);
    expect(only({ tasks: [task('t1', conversation())], escalations }).group).toBe('needs_you');
  });

  it('marks a task with nothing to report as done with no signal', () => {
    const row = only({ tasks: [task('t1')] });
    expect([row.group, row.signal]).toEqual(['done', 'no_signal']);
  });

  it('rolls conversations up: blocker over working over your turn', () => {
    const blocked = conversation({ id: 'c2', status: 'error' });
    const finished = conversation({ id: 'c3', status: 'completed', seen: false });
    expect(only({ tasks: [task('t1', conversation(), finished, blocked)] })).toMatchObject({
      group: 'needs_you',
      conversationId: 'c2',
    });
    expect(only({ tasks: [task('t1', finished, conversation())] }).group).toBe('working');
  });

  it('gives 16 attended sessions 16 rows', () => {
    const tasks = Array.from({ length: 16 }, (_, i) => task(`t${i}`, conversation()));
    expect(build({ tasks })).toHaveLength(16);
  });

  it('rolls a job into its task and gives a task-less job its own row', () => {
    const tasks = [task('t1', conversation({ status: 'idle' }))];
    const rows = build({
      tasks,
      jobs: [
        job({ id: 'j1', taskId: 't1', state: 'blocked', reason: 'gate failed' }),
        job({ id: 'j2', state: 'ready' }),
      ],
    });
    expect(rows.map((r) => [r.id, r.group, r.activity])).toEqual([
      ['t1', 'needs_you', 'gate failed'],
      ['job:j2', 'working', 'queued'],
    ]);
  });

  it('keeps a proposal out of the rows and lists it in the Digest', () => {
    const jobs = [job({ proposed: true, state: 'proposed' })];
    expect(build({ jobs })).toEqual([]);
    expect(digestLines(build({ jobs }), jobs)).toEqual([
      { id: 'job:j1', kind: 'proposal', title: 'Fix it', detail: null },
    ]);
  });

  it('digests blocked jobs and first-window stalls, one line per subject', () => {
    const tasks = [task('t1', conversation()), task('t2', conversation())];
    const jobs = [job({ taskId: 't1', state: 'blocked', reason: 'no tests' })];
    const stalls = new Map([
      ['t1', 'first' as const],
      ['t2', 'first' as const],
    ]);
    expect(digestLines(build({ tasks, jobs, stalls }), jobs)).toEqual([
      { id: 't1', kind: 'blocked', title: 'Task t1', detail: 'no tests' },
      { id: 't2', kind: 'stall', title: 'Task t2', detail: null },
    ]);
  });

  it('keeps a ready PR in Ready for review and never in the Digest', () => {
    const jobs = [
      job({ state: 'done', landing: { state: 'ready', ci: 'green', tier: 'low', reason: null } }),
    ];
    const rows = build({ jobs, stalls: new Map([['job:j1', 'first']]) });
    expect(rows[0]?.group).toBe('ready_for_review');
    expect(digestLines(rows, jobs)).toEqual([]);
  });

  it('orders Needs you oldest first and ready PRs before your-turn rows', () => {
    const rows = build({
      tasks: [
        task('new', conversation({ status: 'error', lastInteractedAt: 900 })),
        task('old', conversation({ status: 'error', lastInteractedAt: 10 })),
        task('turn', conversation({ status: 'completed', seen: false, lastInteractedAt: 1 })),
      ],
      jobs: [
        job({
          state: 'done',
          landing: { state: 'ready', ci: 'green', tier: 'low', reason: null },
          updatedAt: 800,
        }),
      ],
    });
    const groups = groupRows(rows);
    expect(groups.needs_you.map((r) => r.id)).toEqual(['old', 'new']);
    expect(groups.ready_for_review.map((r) => r.id)).toEqual(['job:j1', 'turn']);
  });

  it('keeps the time a row entered its group', () => {
    const memory: RowMemory = new Map();
    const tasks = (status: MissionConversation['status']) => [task('t1', conversation({ status }))];
    expect(build({ tasks: tasks('working') }, memory)[0]?.since).toBe(500);
    expect(build({ tasks: tasks('working') }, memory, NOW + 5)[0]?.since).toBe(500);
    expect(build({ tasks: tasks('error') }, memory, NOW + 9)[0]?.since).toBe(NOW + 9);
  });

  it('does not restart time in state when conversations load after the first derivation', () => {
    const memory: RowMemory = new Map();
    expect(build({ tasks: [task('t1')] }, memory)[0]?.signal).toBe('no_signal');
    const tasks = [task('t1', conversation({ status: 'error' }))];
    expect(build({ tasks }, memory, NOW + 5)[0]).toMatchObject({ group: 'needs_you', since: 500 });
  });

  it('gets proposals, ready PRs and stuck landings from real Brain jobs', () => {
    const brain = new Brain({ store: new InMemoryBrainStore() });
    const real = (title: string, over: Partial<Job>) => ({
      ...brain.createJob({ role: 'brain', brainId: 'b' }, { projectId: 'p1', title }),
      ...over,
    });
    const landing = (state: 'ready' | 'needs_human'): Job['landing'] => ({
      state,
      tier: 'low',
      repo: 'o/r',
      branch: 'factory/j',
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
      reason: state === 'needs_human' ? 'merge conflict' : null,
      updatedAt: 1,
    });
    const source = {
      kind: 'monitor',
      externalId: 'e1',
      url: null,
      trusted: false,
      trustedLabelAt: null,
      trustedContentHash: null,
    } as const;
    const jobs = [
      real('proposal', { state: 'proposed', source }),
      real('pr', { state: 'done', landing: landing('ready') }),
      real('stuck', { state: 'done', landing: landing('needs_human') }),
    ].map((j) => ({ ...jobView(j), taskId: null }));
    const rows = build({ jobs });

    expect(rows.map((r) => [r.name, r.group, r.activity, r.tier, r.ci])).toEqual([
      ['pr', 'ready_for_review', 'PR ready for review', 'low', 'green'],
      ['stuck', 'needs_you', 'merge conflict', 'low', 'green'],
    ]);
    expect(digestLines(rows, jobs).map((l) => [l.kind, l.title, l.detail])).toEqual([
      ['proposal', 'proposal', null],
      ['blocked', 'stuck', 'merge conflict'],
    ]);
  });
});
