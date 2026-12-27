/**
 * Mission Control rows: one per task (its conversations roll up into it) plus one per queued job
 * with no task. Grouping is `deriveFleetGroup`'s; this file only gathers its inputs.
 */
import {
  deriveFleetGroup,
  type DigestItem,
  type Escalation,
  type FleetGroup,
  type FleetSignals,
} from '@emdash/core/runtimes/factory/api';
import type { BrainJobView } from '@core/features/brain/api';
import { localFleetInput, type LocalTaskSignal } from '@core/features/escalations/api/schemas';
import { computeCheckRunsSummary, type CheckRun } from '@core/features/github/api/browser/checks';
import type { AgentStatus } from '@core/primitives/agents/api';
import type { HostState } from '../api/contract';

export type MissionConversation = {
  id: string;
  status: AgentStatus;
  seen: boolean;
  notificationType: string | null;
  isAcp: boolean;
  lastInteractedAt: number | null;
};

export type MissionTask = {
  id: string;
  projectId: string;
  name: string;
  conversations: MissionConversation[];
};

export type MissionJob = {
  id: string;
  projectId: string;
  title: string;
  state: NonNullable<FleetSignals['job']>['state'];
  reason: string | null;
  updatedAt: number;
  /** Null for a job that no lane (and so no task) holds. */
  taskId: string | null;
  proposed: boolean;
  landing:
    | (NonNullable<FleetSignals['landing']> & {
        tier: string;
        reason: string | null;
        repo?: string;
        prNumber?: number | null;
      })
    | null;
};

/** A factory job works in its own Task; the user's own job in the task of the lane that holds it. */
export function toMissionJobs(
  jobs: readonly BrainJobView[],
  taskByLane: ReadonlyMap<string, string>
): MissionJob[] {
  return jobs.map((job) => ({
    ...job,
    taskId: job.taskId ?? ((job.laneId && taskByLane.get(job.laneId)) || null),
  }));
}

export type MissionInput = {
  tasks: MissionTask[];
  jobs: MissionJob[];
  /** Row id → E-05's stall window and pending ACP permissions (stages A and B). */
  signals: ReadonlyMap<string, LocalTaskSignal>;
  /** What the host lists (stage C). Absent without one, and in the rows the desktop publishes. */
  hostEscalations?: readonly Escalation[];
  /** False while jobs, lanes or signals are still loading: `memory` is then neither read nor written. */
  loaded: boolean;
};

export type MissionRow = {
  id: string;
  projectId: string;
  taskId: string | null;
  /** The conversation that decides the row's state. */
  conversationId: string | null;
  jobId: string | null;
  name: string;
  activity: string;
  group: FleetGroup;
  signal: 'live' | 'no_signal';
  since: number;
  tier: string | null;
  stall: 'first' | 'second' | null;
  /** The conversations `stall` is about: not always `conversationId`. */
  stalledConversationIds: string[];
  /** Conversations with a pending ACP permission: not always `conversationId`. */
  permissionConversationIds: string[];
  /** The host's open requests about this row. Its drafts and alarms are not rows. */
  hostEscalations: Escalation[];
  ci: NonNullable<FleetSignals['landing']>['ci'] | null;
  /** The factory job's pull request, from its landing. */
  pr: { number: number; url: string } | null;
};

/** What each row's last derivation said, for `previousGroup` and time in state. */
export type RowMemory = Map<string, { group: FleetGroup; since: number }>;

const isFinishedTurn = (c: MissionConversation) =>
  c.status === 'completed' ||
  (c.status === 'awaiting-input' && c.notificationType === 'idle_prompt');

/** Lower wins: blocker, then working, then an unread finished turn, then the rest. */
function rank(c: MissionConversation): number {
  if (c.status === 'error' || (c.status === 'awaiting-input' && !isFinishedTurn(c))) return 0;
  if (c.status === 'working') return 1;
  return isFinishedTurn(c) && !c.seen ? 2 : 3;
}

function activityFor(
  group: FleetGroup,
  conversation: MissionConversation | undefined,
  job: MissionJob | undefined,
  stall: MissionRow['stall'],
  asked: Escalation | undefined
): string {
  if (group === 'needs_you') {
    if (conversation?.status === 'error') return 'agent error';
    if (conversation && rank(conversation) === 0) {
      if (conversation.notificationType === 'permission_prompt') return 'waiting for permission';
      if (conversation.notificationType === 'elicitation_dialog') return 'has a question';
      return 'waiting for input';
    }
    if (asked) return asked.kind === 'permission' ? 'waiting for permission' : 'has a question';
    if (stall === 'second') return 'stalled';
    return job?.reason ?? job?.landing?.reason ?? 'needs you';
  }
  if (group === 'ready_for_review') {
    return job?.landing?.state === 'ready' ? 'PR ready for review' : 'your turn';
  }
  if (group === 'done') return 'idle';
  if (job?.state === 'ready') return 'queued';
  if (job?.state === 'proposed') return 'waiting on a dependency';
  return job?.title ?? 'working';
}

function toRow(
  base: Pick<MissionRow, 'id' | 'projectId' | 'taskId' | 'name'>,
  conversations: MissionConversation[],
  job: MissionJob | undefined,
  input: MissionInput,
  memory: RowMemory,
  now: number
): MissionRow | null {
  const conversation = [...conversations].sort((a, b) => rank(a) - rank(b))[0];
  const signal = input.signals.get(base.id);
  const { stall, escalations } = localFleetInput(signal);
  const jobId = job?.id;
  const hostEscalations = (input.hostEscalations ?? []).filter(
    ({ kind, state, subject, expiresAt }) =>
      state === 'open' &&
      expiresAt > now &&
      (kind === 'permission' || kind === 'question') &&
      (subject.taskId === null
        ? jobId !== undefined && subject.jobId === jobId
        : subject.taskId === base.taskId)
  );
  const previous = memory.get(base.id);
  const derived = deriveFleetGroup({
    job: job ? { state: job.state, proposed: job.proposed } : null,
    agent: conversation
      ? {
          status: conversation.status,
          notificationType: conversation.notificationType,
          seen: conversation.seen,
        }
      : null,
    landing: job?.landing ? { state: job.landing.state, ci: job.landing.ci } : null,
    stall,
    now,
    previousGroup: previous?.group ?? null,
    receivedAt: null,
    escalations: [...escalations, ...hostEscalations],
  });
  if (!derived) return null;

  const since =
    previous?.group === derived.group
      ? previous.since
      : previous
        ? now
        : (conversation?.lastInteractedAt ?? job?.updatedAt ?? now);
  // A row with nothing loaded yet (conversations arrive late) has not entered a group.
  if (conversation || job || previous) memory.set(base.id, { group: derived.group, since });

  const { repo, prNumber } = job?.landing ?? {};
  return {
    ...base,
    ...derived,
    conversationId: conversation?.id ?? null,
    jobId: job?.id ?? null,
    activity: activityFor(derived.group, conversation, job, stall, hostEscalations[0]).slice(
      0,
      120
    ),
    since,
    stall,
    stalledConversationIds: signal?.stalledConversationIds ?? [],
    permissionConversationIds: signal?.permissionConversationIds ?? [],
    hostEscalations,
    tier: job?.landing?.tier ?? null,
    ci: job?.landing?.ci ?? null,
    pr:
      repo && prNumber != null
        ? { number: prNumber, url: `https://github.com/${repo}/pull/${prNumber}` }
        : null,
  };
}

export function checksCi(checks: CheckRun[]): 'red' | 'pending' | 'green' | null {
  if (checks.length === 0) return null;
  const { failed, pending } = computeCheckRunsSummary(checks);
  if (failed > 0) return 'red';
  return pending > 0 ? 'pending' : 'green';
}

/** Lower wins a task's row: a blocker, then a ready PR, then an open job, then the rest. */
function jobRank(job: MissionJob): number {
  if (job.state === 'blocked' || job.state === 'failed') return 0;
  if (job.landing?.state === 'needs_human') return 0;
  if (job.landing?.state === 'ready') return 1;
  return job.state === 'done' ? 3 : 2;
}

export function buildMissionRows(
  input: MissionInput,
  memory: RowMemory,
  now: number
): MissionRow[] {
  // A row derived without its job would record the wrong group and reset its time in state.
  const seen: RowMemory = input.loaded ? memory : new Map();
  const taskIds = new Set(input.tasks.map((task) => task.id));
  const jobsByTask = new Map<string, MissionJob>();
  // Best last, so it wins when a task holds more than one job.
  const byPriority = [...input.jobs].sort(
    (a, b) => jobRank(b) - jobRank(a) || a.updatedAt - b.updatedAt
  );
  for (const job of byPriority) {
    if (job.taskId && !job.proposed) jobsByTask.set(job.taskId, job);
  }

  const rows = input.tasks.map((task) =>
    toRow(
      { id: task.id, projectId: task.projectId, taskId: task.id, name: task.name },
      task.conversations,
      jobsByTask.get(task.id),
      input,
      seen,
      now
    )
  );
  for (const job of input.jobs) {
    const onTask = job.taskId !== null && taskIds.has(job.taskId);
    if (onTask && jobsByTask.get(job.taskId!) === job) continue;
    const row = toRow(
      { id: `job:${job.id}`, projectId: job.projectId, taskId: null, name: job.title },
      [],
      job,
      input,
      seen,
      now
    );
    // A task's other jobs get a row only while they still need someone.
    if (onTask && row?.group !== 'needs_you' && row?.group !== 'ready_for_review') continue;
    rows.push(row);
  }
  return rows.filter((row) => row !== null);
}

/** Needs you oldest first; Ready for review lists ready PRs before "your turn" rows. */
export function groupRows(rows: readonly MissionRow[]): Record<FleetGroup, MissionRow[]> {
  const of = (group: FleetGroup) =>
    rows.filter((row) => row.group === group).sort((a, b) => a.since - b.since);
  const isPr = (row: MissionRow) => Number(row.activity === 'PR ready for review');
  return {
    needs_you: of('needs_you'),
    ready_for_review: of('ready_for_review').sort((a, b) => isPr(b) - isPr(a)),
    working: of('working'),
    done: of('done'),
  };
}

export type DigestLine = {
  id: string;
  kind: 'proposal' | 'blocked' | 'stall' | 'draft' | 'event' | 'factory';
  title: string;
  /** Untrusted: a job's reason can quote an agent, a draft or a quote is someone's text. */
  detail: string | null;
  /** Written by the host, never untrusted text. */
  summary?: string;
  /** From the source, so only opened after a confirm. */
  url?: string | null;
  /** Events folded into this line. */
  count?: number;
  /** A reply that waits for Send or Discard. */
  draft?: Escalation;
};

/** This Mac derives these from its own rows, jobs and Pause; the host's copies come from them. */
const SHOWN_HERE: readonly DigestItem['kind'][] = [
  'blocked',
  'stall',
  'paused',
  'budget',
  'proposal',
];

const hostLine = (item: DigestItem): DigestLine => ({
  id: `host:${item.id}`,
  kind: item.source === 'factory' ? 'factory' : 'event',
  title: item.title,
  detail: item.quote,
  summary: item.summary,
  url: item.url,
  count: item.count,
});

/** One line per subject. Ready PRs live in Ready for review only (R5-16). */
export function digestLines(
  rows: readonly MissionRow[],
  jobs: readonly MissionJob[],
  host?: Pick<HostState, 'escalations' | 'digest'> | null
): DigestLine[] {
  const drafts = (host?.escalations ?? []).filter((e) => e.kind === 'draft' && e.state === 'open');
  // A draft stands for its whole thread.
  const subjects = new Set(drafts.map((e) => e.dedupeKey.slice('draft:'.length)));
  const fromHost = (host?.digest ?? []).filter(
    (item) => !SHOWN_HERE.includes(item.kind) && !subjects.has(item.subjectKey)
  );
  const waiting = drafts.map(
    (e): DigestLine => ({
      id: `draft:${e.id}`,
      kind: 'draft',
      title: e.title,
      detail: e.bound.type === 'draft' ? e.bound.text : null,
      summary: e.body,
      url: e.subject.url,
      draft: e,
    })
  );

  const lines = new Map<string, DigestLine>();
  for (const job of jobs) {
    if (job.proposed) {
      const id = `job:${job.id}`;
      lines.set(id, { id, kind: 'proposal', title: job.title, detail: null });
    }
  }
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  for (const row of rows) {
    const job = row.jobId ? jobsById.get(row.jobId) : undefined;
    if (job?.landing?.state === 'ready') continue;
    const needsHuman = job?.landing?.state === 'needs_human';
    if (job?.state === 'blocked' || job?.state === 'failed' || needsHuman) {
      const detail = job?.reason ?? job?.landing?.reason ?? null;
      lines.set(row.id, { id: row.id, kind: 'blocked', title: row.name, detail });
    } else if (row.stall === 'first') {
      lines.set(row.id, { id: row.id, kind: 'stall', title: row.name, detail: null });
    }
  }
  return [
    ...fromHost.filter((item) => item.pinned).map(hostLine),
    ...waiting,
    ...lines.values(),
    ...fromHost.filter((item) => !item.pinned).map(hostLine),
  ];
}
