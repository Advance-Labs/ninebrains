import { IllegalTransitionError } from './errors';
import type { JobId, JobState, LandingState, RequeueReason } from './types';

/** Failed gate runs allowed before a job is blocked. */
export const MAX_ATTEMPTS = 3;

/**
 * Every legal edge of the job state machine. Anything not listed throws.
 *
 *   proposed -> ready -> claimed -> running -> verifying -> done
 *                  ^                  ^           |
 *                  |                  +-----------+  gate failed (attempts += 1)
 *   blocked / failed --requeue--> ready | proposed
 *
 * - `proposed` means "exists but not ready": it has an unfinished dependency
 *   or has not been promoted yet. `ready -> proposed` happens when a new
 *   unmet dependency is linked in.
 * - `claimed -> ready` releases a claim (lane went away before starting).
 * - Any live state can go to `blocked` (lane gave up, attempt cap, Brain
 *   decision). `failed` is for runs that crashed or were abandoned.
 * - `done` is terminal. Removal from a plan archives, it does not transition.
 *   One exception, outside this table: a factory job whose landing is still open
 *   may go `done -> ready` (see `FactoryRequeue`).
 * - An interrupted factory job goes `failed -> ready` over the existing edges.
 */
const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  proposed: ['ready', 'blocked', 'failed'],
  ready: ['proposed', 'claimed', 'blocked', 'failed'],
  claimed: ['running', 'ready', 'blocked', 'failed'],
  running: ['verifying', 'blocked', 'failed'],
  verifying: ['done', 'running', 'blocked', 'failed'],
  done: [],
  blocked: ['ready', 'proposed'],
  failed: ['ready', 'proposed'],
};

/** What a factory requeue passes to unlock `done -> ready`. */
export interface FactoryRequeue {
  /** `job.landing?.state`; undefined for a job without landing. */
  landingState: LandingState | undefined;
  requeueReason: RequeueReason | null | undefined;
}

export function canTransition(from: JobState, to: JobState, factory?: FactoryRequeue): boolean {
  if (TRANSITIONS[from].includes(to)) return true;
  if (from !== 'done' || to !== 'ready') return false;
  const { landingState, requeueReason } = factory ?? {};
  return (
    landingState !== undefined &&
    landingState !== 'landed' &&
    landingState !== 'closed' &&
    (requeueReason === 'ci_red' || requeueReason === 'regate')
  );
}

export function allowedTransitions(from: JobState): readonly JobState[] {
  return TRANSITIONS[from];
}

export function assertTransition(
  jobId: JobId,
  from: JobState,
  to: JobState,
  factory?: FactoryRequeue
): void {
  if (!canTransition(from, to, factory)) {
    throw new IllegalTransitionError(jobId, from, to);
  }
}

/** States in which a lane holds the job. */
export const HELD_STATES: readonly JobState[] = ['claimed', 'running', 'verifying'];

export function isTerminal(state: JobState): boolean {
  return TRANSITIONS[state].length === 0;
}
