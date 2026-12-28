/**
 * Fleet derivation (software-factory contracts §3.3). Pure and browser-safe: the desktop derives
 * rows locally, and the host re-derives published rows with its own clock and escalations.
 */
import { JOB_STATES, landingStates, riskTiers } from '@ninebrains/brain-core/types';
import { z } from 'zod';

/** Plain constants the deriver reads; C0-C builds the escalation schemas on them. */
export const escalationKinds = ['permission', 'question', 'draft', 'host'] as const;
export type EscalationKind = (typeof escalationKinds)[number];
export const escalationStates = [
  'open',
  'answered',
  'applied',
  'stale',
  'expired',
  'retracted',
] as const;
export type EscalationState = (typeof escalationStates)[number];
export const escalationUrgency = ['digest', 'normal'] as const; // no 'critical' (decision R3-6)
export type EscalationUrgency = (typeof escalationUrgency)[number];

export const fleetGroups = ['needs_you', 'ready_for_review', 'working', 'done'] as const;
export type FleetGroup = (typeof fleetGroups)[number];

const ciSchema = z.enum(['none', 'pending', 'green', 'red']);

/** Everything except time and escalations; travels on the row. */
export const fleetSignalsSchema = z.object({
  job: z
    .object({
      state: z.enum(JOB_STATES),
      proposed: z.boolean(),
      /** `archivedAt` is set. Archived jobs are not rows. */
      archived: z.boolean().optional(),
    })
    .nullable(),
  /**
   * Rolled up over the task's conversations (R4-12). `completed` is set by the TUI Stop hook at
   * every turn end; `notificationType` is the attention type that set `awaiting-input`
   * (null when the provider sends none). `seen` is the existing per-conversation seen flag.
   */
  agent: z
    .object({
      status: z.enum(['working', 'idle', 'awaiting-input', 'error', 'completed']),
      notificationType: z.string().nullable(),
      seen: z.boolean(),
    })
    .nullable(),
  landing: z.object({ state: z.enum(landingStates), ci: ciSchema }).nullable(),
  /** E-05's watchdog (R5-8): row state, not an escalation. 'second' is a blocker. */
  stall: z.enum(['first', 'second']).nullable(),
});
export type FleetSignals = z.infer<typeof fleetSignalsSchema>;

export interface FleetInput extends FleetSignals {
  /** The deriver's own clock: the desktop's when local, the host's when it re-derives. */
  now: number;
  previousGroup: FleetGroup | null;
  /** Host clock; null when derived on the desktop. */
  receivedAt: number | null;
  /** Stages A/B: pending ACP permissions only (local). Stage C: host escalations. */
  escalations: Array<{ kind: EscalationKind; state: EscalationState; urgency: EscalationUrgency }>;
}

export const fleetRowSchema = z.object({
  /** taskId; `job:<jobId>` for a queued job that has no task yet. */
  id: z.string(),
  name: z.string(),
  activity: z.string().max(120),
  group: z.enum(fleetGroups),
  signal: z.enum(['live', 'no_signal']),
  sinceMs: z.number().int(),
  /** Lets the host re-derive with its clock and its escalations. */
  signals: fleetSignalsSchema,
  pr: z.object({ number: z.number().int(), url: z.string(), ci: ciSchema }).nullable(),
  diff: z.object({ added: z.number().int(), removed: z.number().int() }).nullable(),
  tier: z.enum(riskTiers).nullable(),
  escalationIds: z.array(z.string()),
  sourceDeviceId: z.string(),
  /** Host clock; null on the desktop. */
  receivedAt: z.number().int().nullable(),
});
export type FleetRow = z.infer<typeof fleetRowSchema>;

export const FLEET_STALE_AFTER_MS = 60_000;

/** Pure. null = not a fleet row. The row numbers are the contract's table; first match wins. */
export function deriveFleetGroup(
  input: FleetInput
): { group: FleetGroup; signal: 'live' | 'no_signal' } | null {
  const { job, agent, landing, previousGroup, receivedAt, escalations } = input;
  const live = (group: FleetGroup) => ({ group, signal: 'live' as const });
  const noSignal = (group: FleetGroup) => ({ group, signal: 'no_signal' as const });
  const asksYou = escalations.some(
    (e) => e.state === 'open' && (e.kind === 'permission' || e.kind === 'question')
  );

  // 1
  if (job?.proposed || job?.archived) return null;
  // 2
  if (receivedAt !== null && input.now - receivedAt > FLEET_STALE_AFTER_MS) {
    if (asksYou) return noSignal('needs_you');
    const answered = escalations.some((e) => e.state === 'answered');
    return noSignal(answered ? 'working' : (previousGroup ?? 'working'));
  }
  // 3
  if (!job && !agent && !landing) return noSignal(previousGroup ?? 'done');
  // 4
  if (asksYou) return live('needs_you');

  const idlePrompt = agent?.notificationType === 'idle_prompt';
  const finishedTurn =
    agent?.status === 'completed' || (agent?.status === 'awaiting-input' && idlePrompt);
  // 5: an unknown or absent notification type is treated as a blocker
  if (
    agent?.status === 'error' ||
    (agent?.status === 'awaiting-input' && !idlePrompt) ||
    input.stall === 'second'
  ) {
    return live('needs_you');
  }
  // 6
  if (job?.state === 'blocked' || job?.state === 'failed' || landing?.state === 'needs_human') {
    return live('needs_you');
  }
  // 7
  if (landing?.state === 'ready') return live('ready_for_review');
  // 8
  if (finishedTurn && !agent.seen) return live('ready_for_review');
  // 9
  if (
    job?.state === 'ready' ||
    job?.state === 'claimed' ||
    job?.state === 'running' ||
    job?.state === 'verifying' ||
    agent?.status === 'working' ||
    landing?.state === 'branch' ||
    landing?.state === 'pr_open' ||
    landing?.state === 'ci_pending'
  ) {
    return live('working');
  }
  // 10
  const jobDone =
    job?.state === 'done' && (!landing || landing.state === 'landed' || landing.state === 'closed');
  if (jobDone || (!job && (agent?.status === 'idle' || (finishedTurn && agent.seen)))) {
    return live('done');
  }
  // 11
  return noSignal(previousGroup ?? 'working');
}
