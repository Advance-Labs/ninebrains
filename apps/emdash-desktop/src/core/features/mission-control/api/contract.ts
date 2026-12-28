/** What Mission Control and Settings → Factory know of the factory host (V-05). Browser-safe. */
import {
  digestItemSchema,
  escalationSchema,
  hostCapsSchema,
  monitorConfigSchema,
  monitorSettingsSchema,
  monitorStatusSchema,
} from '@emdash/core/runtimes/factory/api';
import { defineContract, fallible, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';

export const missionControlDomain = 'missionControl' as const;

export const hostStateSchema = z.object({
  connection: z.enum(['connecting', 'connected', 'unreachable', 'version_mismatch']),
  /** Open ones, and answered ones the producer has not settled yet. */
  escalations: z.array(escalationSchema),
  /** The last 24 hours, one line per subject. */
  digest: z.array(digestItemSchema),
  /** Null until the first answer. */
  status: monitorStatusSchema.nullable(),
});
export type HostState = z.infer<typeof hostStateSchema>;

export const hostErrorSchema = z.object({
  type: z.enum(['unavailable', 'unreachable', 'presence', 'changed', 'refused']),
  message: z.string(),
});
export type HostError = z.infer<typeof hostErrorSchema>;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Write a time as HH:MM.');
export const hostCapsInputSchema = hostCapsSchema.extend({
  quietHours: z.object({ start: time, end: time }).nullable(),
});

export const hostSettingsSchema = z.object({
  caps: hostCapsSchema,
  /** Null when the host is too old to say what it watches. */
  monitor: monitorSettingsSchema.nullable(),
});
export type HostSettings = z.infer<typeof hostSettingsSchema>;

export const hostStatsSchema = z.object({
  pushesToday: z.number().int(),
  pushesThisWeek: z.number().int(),
  /** Pushes over factory jobs that moved, both in the last 7 days. Null without such a job. */
  pingsPerJob: z.number().nullable(),
  /** Of the answered requests the host still lists. Null without one. */
  medianAnswerMs: z.number().nullable(),
});
export type HostStats = z.infer<typeof hostStatsSchema>;

/** A heavy command on this Mac that has held a gate slot (H-06) for more than 30 minutes. */
export const gateLeaseSchema = z.object({
  id: z.string(),
  /** Null when Ninebrains runs it itself: its own pid is not one to act on. */
  pid: z.number().int().nullable(),
  /** The folder it runs in, by name. */
  folder: z.string().nullable(),
});
export type GateLease = z.infer<typeof gateLeaseSchema>;

const none = z.object({});
const error = hostErrorSchema;

export const missionControlContract = defineContract({
  /** Null without a gateway: the desktop then works alone. */
  host: liveModel({
    key: z.void().optional(),
    states: { state: liveState({ data: hostStateSchema.nullable() }) },
  }),
  /** This Mac's own, so also there without a gateway. */
  gateLeases: liveModel({
    key: z.void().optional(),
    states: { leases: liveState({ data: z.array(gateLeaseSchema) }) },
  }),
  /** `bindingHash` and `revision` are of what was on screen; the host refuses anything newer. */
  answer: fallible({
    input: z.object({
      id: z.string(),
      choiceId: z.string(),
      bindingHash: z.string(),
      revision: z.number().int(),
    }),
    data: z.void(),
    error,
  }),
  /** This Mac's dispatch and the host's monitor. Resume asks for presence once. */
  pause: fallible({ input: z.object({ reason: z.string() }), data: z.void(), error }),
  resume: fallible({ input: none, data: z.void(), error }),
  stats: fallible({ input: none, data: hostStatsSchema, error }),
  settings: fallible({ input: none, data: hostSettingsSchema, error }),
  /** Both saves ask for presence. */
  saveCaps: fallible({ input: hostCapsInputSchema, data: z.void(), error }),
  saveMonitor: fallible({ input: monitorConfigSchema, data: z.void(), error }),
});
