/**
 * Software-factory settings (contracts §4). Stored in desktop app settings, read and written only
 * on the desktop (R2-6). Host caps are separate.
 */
import { z } from 'zod';

/** Only these are settings (R5-21); the rest are the constants below. */
export const factoryBudgetsSchema = z.object({
  maxConcurrentFactoryJobs: z.number().int().min(0).default(1),
  maxOpenFactoryPrs: z.number().int().min(0).default(3),
  /** List-price equivalent; a throttle under the subscription (R2-14). */
  maxUsdPerDay: z.number().min(0).default(25),
  /** Stage C phone notice for attended TUI blockers only, never a finished turn (R4-14). */
  notifyAttendedAwaitingInput: z.boolean().default(true),
});
export type FactoryBudgets = z.infer<typeof factoryBudgetsSchema>;

/** Defines "today". */
export const BUDGET_TZ = 'America/Toronto';
export const MAX_JOBS_PER_DAY = 10;
/** Awake time minus heavy-slot waits; a timeout during sleep or a wait is not a block (R4-15). */
export const MAX_WALL_CLOCK_MINUTES_PER_JOB = 30;
export const MIN_FREE_DISK_GB = 20;
export const PAUSE_ON_BASE_RED = true;
/** `requeueReason: 'interrupted'` never counts. */
export const PAUSE_AFTER_CONSECUTIVE_BLOCKS = 3;

/** Bot logins never count as maintainers: nb-bot, and any GitHub App (`…[bot]`). */
const maintainerLogin = z
  .string()
  .refine((login) => !/^nb-bot$|\[bot\]$/i.test(login), 'Bot accounts cannot be maintainers');

/** Settings → Factory intake (R4-26). No secrets live here. */
export const factoryIntakeSettingsSchema = z.object({
  /** 'owner/name' */
  repos: z.array(z.string()),
  /** Per repo. Necessary, not sufficient: J-03 also requires live `admin` permission (R5-4). */
  githubMaintainers: z.record(z.string(), z.array(maintainerLogin)),
});
export type FactoryIntakeSettings = z.infer<typeof factoryIntakeSettingsSchema>;

/** Machines → host record, additive. */
export const factoryHostSettingsSchema = z.object({
  /** `https://<host>.<tailnet>.ts.net` only. */
  gatewayUrl: z
    .string()
    .regex(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i)
    .nullable(),
});
export type FactoryHostSettings = z.infer<typeof factoryHostSettingsSchema>;

/** Persisted; survives restarts (stage B). */
export const factoryPauseSchema = z.object({
  paused: z.boolean(),
  reason: z.string().nullable(),
  at: z.number().int().nullable(),
  source: z.enum(['user', 'budget', 'host']).nullable(),
});
export type FactoryPause = z.infer<typeof factoryPauseSchema>;
