import { defineContract, fallible, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';
import { localSignalsSchema } from './schemas';

export const escalationsDomain = 'escalations' as const;

export const escalationsContract = defineContract({
  localSignals: liveModel({
    key: z.void().optional(),
    states: { tasks: liveState({ data: localSignalsSchema }) },
  }),
  /** The renderer reports the task on screen, so its own notification is suppressed. */
  setFocusedTask: fallible({
    input: z.object({ taskId: z.string().nullable() }),
    data: z.void(),
    error: z.object({ type: z.literal('unavailable') }),
  }),
});
