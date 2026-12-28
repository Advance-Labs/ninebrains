import { Brain, InMemoryBrainStore, type Job } from '@ninebrains/brain-core';
import { describe, expect, it } from 'vitest';
import { jobView } from '@core/features/brain/api/job-view';
import type { LocalTaskSignal } from '@core/features/escalations/api/schemas';
import {
  digestItem,
  escalation,
  hostState,
} from '@core/features/mission-control/testing/host-fixture';
import {
  buildMissionRows,
  checksCi,
  digestLines,
  groupRows,
  type MissionConversation,
  type MissionInput,
  type MissionJob,
  type RowMemory,
  toMissionJobs,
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

const signal = (over: Partial<LocalTaskSignal>): LocalTaskSignal => ({
  projectId: 'p1',
  taskId: 't1',
  stall: null,
  stalledConversationIds: [],
  permissionConversationIds: [],
  ...over,
});

const build = (input: Partial<MissionInput>, memory: RowMemory = new Map(), now = NOW) =>
  buildMissionRows(
    {
      tasks: [],
      jobs: [],
      signals: new Map(),
      loaded: true,
      ...input,
    },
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
    expect(only({ tasks, signals: new Map([['t1', signal({ stall: 'second' })]]) }).group).toBe(
      'needs_you'
    );
    expect(only({ tasks, signals: new Map([['t1', signal({ stall: 'first' })]]) }).group).toBe(
      'working'
    );
  });

  it('puts a row with an open permission escalation in Needs you', () => {
    const signals = new Map([['t1', signal({ permissionConversationIds: ['c1'] })]]);
    expect(only({ tasks: [task('t1', conversation())], signals }).group).toBe('needs_you');
  });

  it('carries the stalled and the asking conversations, whichever one decides the row', () => {
    const tasks = [
      task('t1', conversation({ id: 'a' }), conversation({ id: 'b' })),
      task('t2', conversation({ id: 'c', status: 'error' }), conversation({ id: 'd' })),
    ];
    const signals = new Map([
      ['t1', signal({ stall: 'second', stalledConversationIds: ['b'] })],
      ['t2', signal({ taskId: 't2', permissionConversationIds: ['d'] })],
    ]);
    expect(build({ tasks, signals })).toMatchObject([
      { conversationId: 'a', stalledConversationIds: ['b'], permissionConversationIds: [] },
      { conversationId: 'c', stalledConversationIds: [], permissionConversationIds: ['d'] },
    ]);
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
    const signals = new Map([
      ['t1', signal({ stall: 'first' })],
      ['t2', signal({ taskId: 't2', stall: 'first' })],
    ]);
    expect(digestLines(build({ tasks, jobs, signals }), jobs)).toEqual([
      { id: 't1', kind: 'blocked', title: 'Task t1', detail: 'no tests' },
      { id: 't2', kind: 'stall', title: 'Task t2', detail: null },
    ]);
  });

  it('keeps a ready PR in Ready for review and never in the Digest', () => {
    const jobs = [
      job({ state: 'done', landing: { state: 'ready', ci: 'green', tier: 'low', reason: null } }),
    ];
    const rows = build({ jobs, signals: new Map([['job:j1', signal({ stall: 'first' })]]) });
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

describe('a factory job on a lane with its own attended task', () => {
  const brain = new Brain({ store: new InMemoryBrainStore() });
  const created = brain.createJob(
    { role: 'brain', brainId: 'app' },
    {
      projectId: 'p1',
      title: 'Fix #7',
      source: {
        kind: 'github-issue',
        externalId: 'o/r#7',
        url: 'https://github.com/o/r/issues/7',
        trusted: true,
        trustedLabelAt: 1,
        trustedContentHash: 'x',
      },
    }
  );
  const factoryJob: Job = {
    ...created,
    state: 'done',
    laneId: 'A',
    landing: {
      state: 'ready',
      tier: 'low',
      repo: 'o/r',
      branch: 'factory/j',
      baseBranch: 'main',
      prNumber: 12,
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
    },
  };
  const lanes = new Map([['A', 'attended']]);
  const pr = { number: 12, url: 'https://github.com/o/r/pull/12' };

  it('gives the lane and the job a row each, with the PR on the job’s', () => {
    const jobs = toMissionJobs([jobView(factoryJob)], lanes);
    const attended = task('attended', conversation());
    const own = task(`factory-${created.id}`);
    expect(
      build({ tasks: [attended, own], jobs }).map((r) => [r.id, r.group, r.jobId, r.pr])
    ).toEqual([
      ['attended', 'working', null, null],
      [`factory-${created.id}`, 'ready_for_review', created.id, pr],
    ]);
    // Its Task is gone or not loaded: a job row carries the PR.
    expect(build({ tasks: [attended], jobs }).map((r) => [r.id, r.taskId, r.pr])).toEqual([
      ['attended', 'attended', null],
      [`job:${created.id}`, null, pr],
    ]);
  });

  it('keeps the user’s own job on the task of its lane', () => {
    const own = jobView({ ...factoryJob, source: undefined, landing: undefined });
    expect(toMissionJobs([own], lanes)[0]?.taskId).toBe('attended');
    expect(toMissionJobs([{ ...own, laneId: null }], lanes)[0]?.taskId).toBeNull();
  });
});

describe('E-05 local signals', () => {
  it('reach the row of their task', () => {
    const signals = new Map([
      ['t1', signal({ taskId: 't1', stall: 'second', stalledConversationIds: ['c2'] })],
      ['t2', signal({ taskId: 't2', stall: 'first' })],
      ['t3', signal({ taskId: 't3', permissionConversationIds: ['c1'] })],
    ]);
    const tasks = ['t1', 't2', 't3', 't4'].map((id) => task(id, conversation()));
    expect(
      build({ tasks, signals }).map((r) => [r.id, r.group, r.stall, r.stalledConversationIds])
    ).toEqual([
      ['t1', 'needs_you', 'second', ['c2']],
      ['t2', 'working', 'first', []],
      ['t3', 'needs_you', null, []],
      ['t4', 'working', null, []],
    ]);
  });
});

describe('rows before the jobs have loaded', () => {
  it('leaves time in state alone', () => {
    const memory: RowMemory = new Map();
    const tasks = [task('t1', conversation())];
    const jobs = [job({ taskId: 't1', state: 'blocked' })];
    const [first] = build({ tasks, jobs }, memory, NOW);
    build({ tasks, loaded: false }, memory, NOW + 1);
    const [again] = build({ tasks, jobs }, memory, NOW + 2);
    expect(again!.since).toBe(first!.since);
  });
});

describe('two jobs on one task', () => {
  const tasks = [task('t1', conversation())];
  const ready = job({
    id: 'a',
    taskId: 't1',
    state: 'done',
    updatedAt: 1,
    landing: { state: 'ready', ci: 'green', tier: 'low', reason: null },
  });
  const running = job({ id: 'b', taskId: 't1', updatedAt: 2 });

  it('keeps a ready PR on the task row after the lane claims the next job', () => {
    const row = only({ tasks, jobs: [ready, running] });
    expect([row.id, row.jobId, row.group]).toEqual(['t1', 'a', 'ready_for_review']);
  });

  it('gives a second job that needs attention its own row and digest line', () => {
    const failed = job({ id: 'c', taskId: 't1', state: 'failed', reason: 'boom', updatedAt: 3 });
    const jobs = [ready, failed, running];
    const rows = build({ tasks, jobs });
    expect(rows.map((row) => [row.id, row.group])).toEqual([
      ['t1', 'needs_you'],
      ['job:a', 'ready_for_review'],
    ]);
    expect(digestLines(rows, jobs).map((line) => line.id)).toEqual(['t1']);
  });
});

describe('CI chip', () => {
  const check = (conclusion: string | null, status = 'COMPLETED') =>
    ({ name: 'ci', status, conclusion }) as Parameters<typeof checksCi>[0][number];

  it('agrees with the pull request checks summary', () => {
    expect(checksCi([])).toBeNull();
    expect(checksCi([check('STARTUP_FAILURE')])).toBe('red');
    expect(checksCi([check('CANCELLED')])).toBe('green');
    expect(checksCi([check(null, 'IN_PROGRESS'), check('SUCCESS')])).toBe('pending');
  });
});

describe('the host', () => {
  const ask = (over: Parameters<typeof escalation>[1] = {}) => {
    const { subject } = escalation('question');
    return escalation('question', { subject: { ...subject, taskId: 't1' }, ...over });
  };

  it('puts a row in Needs you while the host lists its request, and not once answered or expired', () => {
    const tasks = [task('t1', conversation())];
    const memory: RowMemory = new Map();
    const group = (hostEscalations: MissionInput['hostEscalations']) =>
      build({ tasks, hostEscalations }, memory)[0]!;
    expect(group([ask()])).toMatchObject({
      group: 'needs_you',
      activity: 'has a question',
      hostEscalations: [{ id: 'question-1' }],
    });
    for (const over of [{ state: 'answered' as const }, { expiresAt: NOW }]) {
      expect(group([ask(over)])).toMatchObject({ group: 'working', hostEscalations: [] });
    }
  });

  it('finds the row of a job, and leaves drafts and host alarms out of the rows', () => {
    const { subject } = escalation('question');
    const onJob = escalation('permission', { subject: { ...subject, jobId: 'j1' } });
    expect(build({ jobs: [job()], hostEscalations: [onJob] })[0]!.group).toBe('needs_you');
    const others = (['draft', 'host'] as const).map((kind) =>
      escalation(kind, { subject: { ...subject, jobId: 'j1' } })
    );
    expect(build({ jobs: [job()], hostEscalations: others })).toMatchObject([
      { group: 'working', hostEscalations: [] },
    ]);
  });

  it('gives the digest one line per subject: pinned, drafts, proposals, then the rest', () => {
    const draft = escalation('draft', { dedupeKey: 'draft:github:o/r#1' });
    const host = hostState({
      escalations: [draft, escalation('draft', { id: 'sent', state: 'answered' })],
      digest: [
        digestItem(), // the draft's own thread
        digestItem({ id: 'd2', subjectKey: 'github:o/r#2', title: 'Later one', count: 3 }),
        digestItem({ id: 'd3', subjectKey: 'github:o/r#3', title: 'Urgent', pinned: true }),
        // This Mac shows these itself.
        ...(['blocked', 'stall', 'paused', 'budget', 'proposal'] as const).map((kind) =>
          digestItem({ id: kind, kind, subjectKey: kind })
        ),
      ],
    });
    const proposed = job({ id: 'p', proposed: true, title: 'Proposed' });
    const lines = digestLines([], [proposed], host);
    expect(lines.map((line) => [line.kind, line.title])).toEqual([
      ['event', 'Urgent'],
      ['draft', 'A draft'],
      ['proposal', 'Proposed'],
      ['event', 'Later one'],
    ]);
    expect(lines[1]).toMatchObject({ draft: { id: 'draft-1' }, detail: 'Thanks, merged.' });
    expect(lines[3]).toMatchObject({ count: 3 });
  });
});
