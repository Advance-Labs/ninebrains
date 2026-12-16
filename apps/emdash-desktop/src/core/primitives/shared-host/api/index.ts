import z from 'zod';

/**
 * Why a change to data owned by a shared host was refused. `message` is ready to show.
 * Nothing was written when a caller receives this.
 */
export const sharedHostWriteErrorSchema = z.object({
  type: z.enum(['shared-host-unreachable', 'shared-host-deleted', 'shared-host-rejected']),
  message: z.string(),
});

export type SharedHostWriteError = z.infer<typeof sharedHostWriteErrorSchema>;
