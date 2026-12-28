import { defineContract, fallible } from '@emdash/wire/rpc';
import { z } from 'zod';

export const landingDomain = 'landing' as const;

export const landingRepoStatusSchema = z.object({
  /** 'owner/name' */
  repo: z.string(),
  builderCredentialPresent: z.boolean(),
  /**
   * Set only if the builder PAT can read branch rules. S0-a has not reported yet; if it cannot,
   * K drops this field.
   */
  rulesetFound: z.boolean().optional(),
});
export type LandingRepoStatus = z.infer<typeof landingRepoStatusSchema>;

export const landingErrorSchema = z.object({
  type: z.enum(['unavailable']),
  message: z.string(),
});
export type LandingError = z.infer<typeof landingErrorSchema>;

/** K's desktop controller. The landing record itself is brain-core's `Job.landing`. */
export const landingContract = defineContract({
  status: fallible({
    input: z.object({}),
    data: z.object({ repos: z.array(landingRepoStatusSchema) }),
    error: landingErrorSchema,
  }),
});
