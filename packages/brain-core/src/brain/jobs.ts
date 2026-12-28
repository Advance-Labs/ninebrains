import { z } from 'zod';
import { cycleIfAdded } from '../dag';
import {
  CycleError,
  ForbiddenError,
  IllegalTransitionError,
  InvalidInputError,
  NotFoundError,
} from '../errors';
import { assertId } from '../ids';
import { LIMITS } from '../limits';
import { HELD_STATES, MAX_ATTEMPTS, assertTransition } from '../state-machine';
import type {
  JobEdge,
  GateSpec,
  Identity,
  LaneId,
  ProjectId,
  Job,
  JobFactoryFields,
  JobHints,
  JobId,
  JobLanding,
  JobSource,
  JobVerification,
  RequeueReason,
  VerificationStatus,
} from '../types';
import {
  VERIFICATION_STATUSES,
  addressOf,
  jobFactoryFieldsSchema,
  jobLandingSchema,
  laneAddress,
  requeueReasons,
} from '../types';
import { loadLiveJob, requireBrain, requireHolder, requireLane } from './authz';
import {
  type BrainContext,
  type Tx,
  checkText,
  checkTitle,
  touch,
  transition,
  withGateFloor,
} from './context';

/** The factory fields a creator may set. `landing` and `requeueReason` have their own writers. */
export type FactoryJobInput = Pick<JobFactoryFields, 'priority' | 'source' | 'repo' | 'baseBranch'>;

const factoryInputSchema = jobFactoryFieldsSchema.pick({
  priority: true,
  source: true,
  repo: true,
  baseBranch: true,
});

/** Validates the factory fields of a create or plan input and drops everything else. */
export function factoryFields(input: FactoryJobInput): FactoryJobInput {
  const parsed = factoryInputSchema.safeParse(input);
  if (!parsed.success) throw new InvalidInputError(z.prettifyError(parsed.error));
  return Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
}

/** The live job made from this source, if any. One per project (the store's unique index). */
export function findJobBySource(
  ctx: BrainContext,
  projectId: ProjectId,
  source: JobSource | undefined
): Job | undefined {
  if (!source) return undefined;
  // ponytail: scans the project's live jobs; add a store query if intake volume makes it show.
  return ctx.store
    .listJobs({ projectId })
    .find((j) => j.source?.kind === source.kind && j.source.externalId === source.externalId);
}

export interface CreateJobInput extends FactoryJobInput {
  projectId: ProjectId;
  title: string;
  body?: string;
  gateSpec?: GateSpec | null;
  hints?: JobHints;
  dependsOn?: JobId[];
}

/** True when every inbound edge's source job is done (archived sources no longer count). */
export function dependenciesDone(ctx: BrainContext, jobId: JobId): boolean {
  return ctx.store.listEdges({ to: jobId }).every((edge) => {
    const source = ctx.store.getJob(edge.from);
    return !source || source.archivedAt !== null || source.state === 'done';
  });
}

/**
 * Whether a job may wait for a lane: its dependencies are done and it does not come from an
 * untrusted source (J-03). An untrusted one stays `proposed` until the trust rule or the user's
 * Start marks its source trusted.
 */
function startable(ctx: BrainContext, job: Job): boolean {
  return job.source?.trusted !== false && dependenciesDone(ctx, job.id);
}

/** Re-derives `proposed` vs `ready` from `startable`. Other states are left alone. */
export function settle(ctx: BrainContext, tx: Tx, job: Job): Job {
  if (job.archivedAt !== null) return job;
  if (job.state === 'proposed' && startable(ctx, job)) return transition(ctx, tx, job, 'ready');
  if (job.state === 'ready' && !startable(ctx, job)) return transition(ctx, tx, job, 'proposed');
  return job;
}

export function createJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  input: CreateJobInput
): Job {
  requireBrain(identity, 'create_job');
  assertId('projectId', input.projectId);
  checkTitle(input.title);
  checkText('body', input.body ?? '', LIMITS.bodyBytes, false);
  const factory = factoryFields(input);
  const duplicate = findJobBySource(ctx, input.projectId, factory.source);
  if (duplicate) return duplicate;
  const now = ctx.now();
  const job: Job = {
    id: ctx.newId(),
    projectId: input.projectId,
    title: input.title,
    body: input.body ?? '',
    state: 'proposed',
    laneId: null,
    attempts: 0,
    gateSpec: withGateFloor(
      ctx,
      input.projectId,
      input.hints?.kind ?? 'work',
      input.gateSpec ?? null
    ),
    hints: input.hints ?? {},
    result: null,
    reason: null,
    createdBy: addressOf(identity),
    planId: null,
    planNodeId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...factory,
  };
  ctx.store.insertJob(job);
  tx.raise({ type: 'jobChanged', payload: { job, previousState: null } });
  for (const dep of new Set(input.dependsOn ?? [])) {
    const source = loadLiveJob(ctx.store, identity, dep);
    if (source.projectId !== job.projectId)
      throw new InvalidInputError(`dependency ${dep} is in another project`);
    ctx.store.insertEdge({
      from: dep,
      to: job.id,
      projectId: job.projectId,
      planId: null,
      createdAt: now,
    });
  }
  return settle(ctx, tx, job);
}

/**
 * Adds `to depends on from`. Idempotent. Rejects cycles with the cycle path.
 * A `ready` target with a not-done source drops back to `proposed`; jobs a
 * lane already holds are not pulled back (the Brain decides what to do).
 */
export function linkJobs(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  from: JobId,
  to: JobId
): JobEdge {
  requireBrain(identity, 'link_jobs');
  const source = loadLiveJob(ctx.store, identity, from);
  const target = loadLiveJob(ctx.store, identity, to);
  if (source.projectId !== target.projectId)
    throw new InvalidInputError('cannot link jobs across projects');
  const existing = ctx.store.listEdges({ from, to });
  if (existing.length > 0) return existing[0]!;
  const cycle = cycleIfAdded(ctx.store.listEdges({ projectId: source.projectId }), from, to);
  if (cycle) throw new CycleError(cycle);
  const edge: JobEdge = {
    from,
    to,
    projectId: source.projectId,
    planId: null,
    createdAt: ctx.now(),
  };
  ctx.store.insertEdge(edge);
  settle(ctx, tx, target);
  return edge;
}

export function unlinkJobs(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  from: JobId,
  to: JobId
): void {
  requireBrain(identity, 'unlink_jobs');
  ctx.store.deleteEdge(from, to);
  const target = ctx.store.getJob(to);
  if (target) settle(ctx, tx, target);
}

/** A lane claims a ready job in its own project. With `start`, it also begins running it. */
export function claimJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  options: { start?: boolean } = {}
): Job {
  requireLane(identity, 'claim_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  // Factory jobs go out only through the app dispatcher, which holds the Pause and budgets.
  if (job.source) throw new ForbiddenError('factory jobs are dispatched by the app, not claimed');
  if (job.state !== 'ready') {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      'claimed',
      'only ready jobs can be claimed'
    );
  }
  // ILLEGAL_TRANSITION, so the claim_job oldest-ready loop skips it.
  if (ctx.reserveSourcedJobs && job.source) {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      'claimed',
      'only the factory runs this job'
    );
  }
  let claimed = transition(ctx, tx, job, 'claimed', {
    laneId: identity.laneId,
    requeueReason: null,
  });
  setLaneJob(ctx, tx, identity.laneId, claimed.id);
  if (options.start) claimed = transition(ctx, tx, claimed, 'running');
  return claimed;
}

/** The Brain hands a ready job to a specific lane of the same project. */
export function assignJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  laneId: LaneId
): Job {
  requireBrain(identity, 'assign_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  const lane = ctx.store.getLane(laneId);
  if (!lane) throw new NotFoundError('lane', laneId);
  if (lane.projectId !== job.projectId) {
    throw new ForbiddenError(
      `lane ${laneId} belongs to project ${lane.projectId}, job is in ${job.projectId}`
    );
  }
  if (job.state !== 'ready') {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      'claimed',
      'only ready jobs can be assigned'
    );
  }
  const assigned = transition(ctx, tx, job, 'claimed', { laneId, requeueReason: null });
  setLaneJob(ctx, tx, laneId, assigned.id);
  return assigned;
}

export function startJob(ctx: BrainContext, tx: Tx, identity: Identity, jobId: JobId): Job {
  const job = loadLiveJob(ctx.store, identity, jobId);
  requireHolder(identity, job, 'start');
  return transition(ctx, tx, job, 'running');
}

/** Gives back a claimed job that was never started. */
export function releaseJob(ctx: BrainContext, tx: Tx, identity: Identity, jobId: JobId): Job {
  const job = loadLiveJob(ctx.store, identity, jobId);
  requireHolder(identity, job, 'release');
  const released = transition(ctx, tx, job, 'ready', { laneId: null });
  if (job.laneId) setLaneJob(ctx, tx, job.laneId, null);
  return settle(ctx, tx, released);
}

export function completeJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  report: { summary: string; artifacts?: string[] }
): Job {
  const job = loadLiveJob(ctx.store, identity, jobId);
  requireHolder(identity, job, 'complete');
  checkText('summary', report.summary, LIMITS.summaryBytes);
  const artifacts = report.artifacts ?? [];
  if (artifacts.length > LIMITS.artifacts)
    throw new InvalidInputError(`at most ${LIMITS.artifacts} artifacts`);
  return transition(ctx, tx, job, 'verifying', { result: { summary: report.summary, artifacts } });
}

export interface GateOutcomeInput {
  pass: boolean;
  feedback?: string;
  /**
   * The runner's verdict, stored on `result.verification`. `passed` and
   * `unverified` need `pass: true`; `failed` needs `pass: false`.
   */
  status?: VerificationStatus;
  /**
   * The 1-based attempt the verdict is for. When set it must equal
   * `attempts + 1`, so a replayed verdict (a runner that crashed after
   * recording, then ran again) can never count an attempt twice.
   */
  attempt?: number;
  /** Absolute path of the attempt's evidence manifest. */
  evidencePath?: string;
  /** Commit the gates ran on, and the merge-base the reviewer diffed against. */
  headSha?: string;
  baseSha?: string;
}

function verificationOf(
  ctx: BrainContext,
  job: Job,
  outcome: GateOutcomeInput
): JobVerification | undefined {
  const current = job.attempts + 1;
  const target = outcome.pass ? 'done' : 'running';
  if (outcome.attempt !== undefined && outcome.attempt !== current) {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      target,
      `verdict is for attempt ${outcome.attempt}, the job is on attempt ${current}`
    );
  }
  if (outcome.evidencePath !== undefined && outcome.evidencePath.length > LIMITS.pathChars)
    throw new InvalidInputError(`evidencePath exceeds ${LIMITS.pathChars} characters`);
  if (outcome.status === undefined) return undefined;
  if (!VERIFICATION_STATUSES.includes(outcome.status))
    throw new InvalidInputError(`unknown verification status ${outcome.status}`);
  if ((outcome.status === 'failed') === outcome.pass)
    throw new InvalidInputError(`status ${outcome.status} contradicts pass: ${outcome.pass}`);
  return {
    status: outcome.status,
    verified: outcome.status === 'passed',
    attempt: current,
    evidencePath: outcome.evidencePath ?? null,
    at: ctx.now(),
    ...(outcome.headSha !== undefined && { headSha: outcome.headSha }),
    ...(outcome.baseSha !== undefined && { baseSha: outcome.baseSha }),
  };
}

function withVerification(job: Job, verification: JobVerification | undefined): Partial<Job> {
  if (!verification) return {};
  return { result: { summary: '', artifacts: [], ...job.result, verification } };
}

/**
 * Outcome of the job's gates. Pass: `done`, logged, dependents promoted.
 * Fail: `attempts += 1` and back to `running` with the feedback in the lane's
 * inbox, or `blocked` once `MAX_ATTEMPTS` failures have accumulated.
 */
export function recordGateResult(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  outcome: GateOutcomeInput
): Job {
  requireBrain(identity, 'record_gate_result');
  const job = loadLiveJob(ctx.store, identity, jobId);
  if (job.state !== 'verifying') {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      outcome.pass ? 'done' : 'running',
      'job is not verifying'
    );
  }
  const verified = withVerification(job, verificationOf(ctx, job, outcome));
  if (outcome.pass) {
    const done = transition(ctx, tx, job, 'done', { reason: null, ...verified });
    ctx.store.insertDone({
      id: ctx.newId(),
      jobId: done.id,
      projectId: done.projectId,
      laneId: done.laneId,
      summary: done.result?.summary ?? '',
      artifacts: done.result?.artifacts ?? [],
      at: ctx.now(),
    });
    if (done.laneId) setLaneJob(ctx, tx, done.laneId, null);
    settleDependents(ctx, tx, done.id);
    return done;
  }

  const attempts = job.attempts + 1;
  const feedback = (outcome.feedback ?? '').slice(0, LIMITS.reasonChars);
  if (job.laneId && feedback) {
    const message = {
      id: ctx.newId(),
      from: addressOf(identity),
      to: laneAddress(job.laneId),
      body: `Gate failed for job ${job.id} (attempt ${attempts}/${MAX_ATTEMPTS}):\n${feedback}`,
      attachments: [],
      createdAt: ctx.now(),
      readAt: null,
      // Gate feedback quotes test output, diffs and web text: data for the lane, not orders.
      untrusted: true,
    };
    ctx.store.insertMessage(message);
    tx.raise({ type: 'messageSent', payload: { message } });
  }
  if (attempts >= MAX_ATTEMPTS) {
    const reason = `gate failed ${attempts} times${feedback ? `: ${feedback}` : ''}`;
    const blocked = transition(ctx, tx, job, 'blocked', { attempts, reason, ...verified });
    tx.raise({ type: 'jobBlocked', payload: { job: blocked, reason } });
    return blocked;
  }
  return transition(ctx, tx, job, 'running', { attempts, ...verified });
}

export function blockJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  reason: string
): Job {
  const job = loadLiveJob(ctx.store, identity, jobId);
  requireHolder(identity, job, 'block');
  checkText('reason', reason, LIMITS.reasonChars);
  const blocked = transition(ctx, tx, job, 'blocked', { reason });
  tx.raise({ type: 'jobBlocked', payload: { job: blocked, reason } });
  return blocked;
}

export function failJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  reason: string
): Job {
  requireBrain(identity, 'fail_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  checkText('reason', reason, LIMITS.reasonChars);
  const failed = transition(ctx, tx, job, 'failed', { reason });
  if (job.laneId) setLaneJob(ctx, tx, job.laneId, null);
  return failed;
}

/** Puts a blocked or failed job back in the queue with a fresh attempt budget. */
export function requeueJob(ctx: BrainContext, tx: Tx, identity: Identity, jobId: JobId): Job {
  requireBrain(identity, 'requeue_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  if (job.state !== 'blocked' && job.state !== 'failed') {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      'ready',
      'only blocked or failed jobs can be requeued'
    );
  }
  const target = startable(ctx, job) ? 'ready' : 'proposed';
  if (job.laneId) setLaneJob(ctx, tx, job.laneId, null);
  return transition(ctx, tx, job, target, {
    attempts: 0,
    laneId: null,
    reason: null,
    result: null,
  });
}

/** Re-derives the readiness of every job depending on `jobId` (held jobs are left alone). */
export function settleDependents(ctx: BrainContext, tx: Tx, jobId: JobId): void {
  for (const edge of ctx.store.listEdges({ from: jobId })) {
    const dependent = ctx.store.getJob(edge.to);
    if (dependent) settle(ctx, tx, dependent);
  }
}

/** The only writer of `Job.landing`. Not a state change. */
export function updateLanding(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  landing: JobLanding
): Job {
  requireBrain(identity, 'update_landing');
  const job = loadLiveJob(ctx.store, identity, jobId);
  const parsed = jobLandingSchema.safeParse(landing);
  if (!parsed.success)
    throw new InvalidInputError(`invalid landing: ${z.prettifyError(parsed.error)}`);
  return touch(ctx, tx, job, { landing: parsed.data });
}

/**
 * The only factory requeue and the only writer of a non-null `requeueReason`.
 * `ci_red` and `regate` take a done job with an open landing back to `ready`;
 * `interrupted` takes a held job there through `failed`. `attempts` is never
 * reset: `ci_red` adds one, and the last one hands the landing to a human.
 * `feedback` quotes CI output, so it is untrusted text.
 */
export function requeueFactoryJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  requeueReason: RequeueReason,
  feedback?: string
): Job {
  requireBrain(identity, 'requeue_factory_job');
  if (!requeueReasons.includes(requeueReason))
    throw new InvalidInputError(`unknown requeue reason ${requeueReason}`);
  const job = loadLiveJob(ctx.store, identity, jobId);
  const interrupted = requeueReason === 'interrupted';
  if (interrupted ? !HELD_STATES.includes(job.state) : job.state !== 'done') {
    throw new IllegalTransitionError(
      job.id,
      job.state,
      'ready',
      `${requeueReason} needs a ${interrupted ? 'held' : 'done'} job`
    );
  }
  const reason = feedback?.slice(0, LIMITS.reasonChars) || null;
  const patch = { requeueReason, laneId: null, result: null, reason };

  if (interrupted) {
    if (job.laneId) setLaneJob(ctx, tx, job.laneId, null);
    const failed = transition(ctx, tx, job, 'failed', patch);
    return settle(ctx, tx, transition(ctx, tx, failed, 'ready'));
  }

  // A done job no longer holds its lane, which may be on another job by now: leave it alone.
  const factory = { landingState: job.landing?.state, requeueReason };
  const attempts = job.attempts + (requeueReason === 'ci_red' ? 1 : 0);
  if (requeueReason === 'ci_red' && attempts >= MAX_ATTEMPTS) {
    assertTransition(job.id, job.state, 'ready', factory);
    const landing: JobLanding = {
      ...job.landing!,
      state: 'needs_human',
      reason,
      updatedAt: ctx.now(),
    };
    return touch(ctx, tx, job, { attempts, landing });
  }
  const ready = transition(ctx, tx, job, 'ready', { ...patch, attempts }, factory);
  settleDependents(ctx, tx, ready.id);
  return settle(ctx, tx, ready);
}

/** Keeps `lane.activeJobId` in step with claims, when the lane is registered. */
function setLaneJob(ctx: BrainContext, tx: Tx, laneId: LaneId, jobId: JobId | null): void {
  const lane = ctx.store.getLane(laneId);
  if (!lane || lane.activeJobId === jobId) return;
  const next = { ...lane, activeJobId: jobId, updatedAt: ctx.now() };
  ctx.store.upsertLane(next);
  tx.raise({ type: 'laneChanged', payload: { lane: next } });
}

/** Intake's write of a source job's content and trust. Readiness is re-derived from the trust. */
export function updateSourceJob(
  ctx: BrainContext,
  tx: Tx,
  identity: Identity,
  jobId: JobId,
  patch: { source: JobSource; title?: string; body?: string; reason?: string | null }
): Job {
  requireBrain(identity, 'update_source_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  if (!job.source) throw new InvalidInputError(`job ${jobId} has no source`);
  const { source } = factoryFields({ source: patch.source });
  if (patch.title !== undefined) checkTitle(patch.title);
  if (patch.body !== undefined) checkText('body', patch.body, LIMITS.bodyBytes, false);
  if (patch.reason) checkText('reason', patch.reason, LIMITS.reasonChars);
  return settle(ctx, tx, touch(ctx, tx, job, { ...patch, source }));
}

/** Drops a job no lane has worked on (its issue was closed or unlabeled). Raises no block. */
export function archiveJob(ctx: BrainContext, tx: Tx, identity: Identity, jobId: JobId): Job {
  requireBrain(identity, 'archive_job');
  const job = loadLiveJob(ctx.store, identity, jobId);
  if ((job.state !== 'proposed' && job.state !== 'ready') || job.landing) {
    throw new InvalidInputError(`job ${jobId} has started and cannot be archived`);
  }
  const archived = touch(ctx, tx, job, { archivedAt: ctx.now() });
  settleDependents(ctx, tx, jobId);
  return archived;
}
