/**
 * Local needs-you signals (software-factory E-05): in-memory only, nothing is stored or published.
 * Browser-safe.
 */
import type { FleetInput, FleetSignals } from '@emdash/core/runtimes/factory/api';
import { z } from 'zod';

export const localTaskSignalSchema = z.object({
  projectId: z.string(),
  taskId: z.string(),
  /** The furthest stall window any conversation of the task is in. */
  stall: z.enum(['first', 'second']).nullable(),
  /** The conversations in that window. */
  stalledConversationIds: z.array(z.string()),
  /** Conversations of the task with an unanswered ACP permission request. */
  permissionConversationIds: z.array(z.string()),
});
export type LocalTaskSignal = z.infer<typeof localTaskSignalSchema>;

/** Keyed by task id. A task with no signal has no entry. */
export const localSignalsSchema = z.record(z.string(), localTaskSignalSchema);
export type LocalSignals = z.infer<typeof localSignalsSchema>;

/** The E-05 share of a fleet row's `FleetInput`, for the Mission Control deriver. */
export function localFleetInput(signal: LocalTaskSignal | undefined): {
  stall: FleetSignals['stall'];
  escalations: FleetInput['escalations'];
} {
  return {
    stall: signal?.stall ?? null,
    escalations: (signal?.permissionConversationIds ?? []).map(() => ({
      kind: 'permission',
      state: 'open',
      urgency: 'normal',
    })),
  };
}
