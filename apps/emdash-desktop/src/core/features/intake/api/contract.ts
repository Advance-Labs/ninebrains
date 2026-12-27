import { defineContract, fallible } from '@emdash/wire/rpc';
import { z } from 'zod';
import { factoryIntakeSettingsSchema } from '@core/features/brain/api/factory-budgets';

export const intakeDomain = 'intake' as const;

export const intakeErrorSchema = z.object({
  type: z.enum(['unavailable', 'presence', 'changed', 'invalid', 'github']),
  message: z.string(),
});
export type IntakeError = z.infer<typeof intakeErrorSchema>;

/** Software-factory issue intake (J-03). Trust actions here ask for presence in main (R5-4). */
export const intakeContract = defineContract({
  settings: fallible({
    input: z.object({}),
    data: factoryIntakeSettingsSchema,
    error: intakeErrorSchema,
  }),
  saveSettings: fallible({
    input: factoryIntakeSettingsSchema,
    data: factoryIntakeSettingsSchema,
    error: intakeErrorSchema,
  }),
  /** A waiting proposal's full body, untrusted, for the user to read before Start. */
  proposal: fallible({
    input: z.object({ jobId: z.string().min(1) }),
    data: z.object({ body: z.string() }),
    error: intakeErrorSchema,
  }),
  /** `body` is the full body the user was shown; a job that differs from it is not started. */
  startProposal: fallible({
    input: z.object({ jobId: z.string().min(1), body: z.string() }),
    data: z.void(),
    error: intakeErrorSchema,
  }),
});
