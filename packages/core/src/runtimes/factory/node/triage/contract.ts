/** The triage unit's Unix-socket contract. Both sides check it: neither trusts the other's data. */
import { defineContract, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import { triageVerdictSchema } from '../../api/events';

export const DEFAULT_TRIAGE_SOCKET_PATH = '/run/ninebrains-triage/triage.sock';

export const triageRequestSchema = z.object({
  rule: z.string().max(100),
  container: z.string().max(200),
  fencedText: z.string().max(20_000),
});
export type TriageRequest = z.infer<typeof triageRequestSchema>;

export const triageReplySchema = z.object({
  /** What the run cost, also when it failed. */
  usd: z.number().nonnegative(),
  outcome: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), verdict: triageVerdictSchema }),
    z.object({
      ok: z.literal(false),
      error: z.enum(['invalid_output', 'auth_expired', 'rate_limited', 'failed']),
      /** `rate_limited` only: when the usage limit resets, if the CLI said so. */
      retryAt: z.number().int().nullable(),
    }),
  ]),
});
export type TriageReply = z.infer<typeof triageReplySchema>;

export const triageUnitContract = defineContract({
  run: procedure({ input: triageRequestSchema, output: triageReplySchema }),
});
