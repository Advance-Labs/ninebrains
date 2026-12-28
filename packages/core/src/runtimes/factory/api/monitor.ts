/** Monitor, host caps, heartbeat and host checks (contracts §3.5). */
import { z } from 'zod';

/** The event kinds a rule matches (P-04); every other kind is ignored. */
export const monitorRuleSchema = z.enum([
  'review_requested',
  'mention',
  'dm',
  'assigned',
  'ci_failed',
  'pr_stale',
]);
export type MonitorRule = z.infer<typeof monitorRuleSchema>;

export const monitorConfigSchema = z.object({
  github: z
    .object({
      orgs: z.array(z.string()),
      user: z.string().nullable(),
      sendAllowed: z.boolean().default(false),
    })
    .nullable(),
  linear: z
    .object({
      teams: z.array(z.string()),
      /**
       * Lucas's Linear display name. Without it `github.user` is used; if that is null or differs
       * from his Linear name, his mentions and assignments are not recognized.
       */
      user: z.string().min(1).optional(),
      sendAllowed: z.boolean().default(false),
    })
    .nullable(),
  slack: z
    .object({
      channels: z.array(z.string()),
      dmsAndMentionsOnly: z.boolean().default(true),
      /** Lucas's Slack member id (`U…`). Without it only mentions of the bot are seen. */
      user: z.string().optional(),
      sendAllowed: z.boolean().default(false),
    })
    .nullable(),
  /** Overrides of the built-in rules. No rule can push. */
  rules: z.partialRecord(monitorRuleSchema, z.enum(['digest', 'triage', 'ignore'])).optional(),
});
export type MonitorConfig = z.infer<typeof monitorConfigSchema>;

/** The send-identity check (SEC-54): only `bot` may send. */
export const sendIdentitySchema = z.enum(['bot', 'mismatch', 'unverified']);
export type SendIdentity = z.infer<typeof sendIdentitySchema>;

/** What the desktop's settings edit: the config as it was set, before the check turns sends off. */
export const monitorSettingsSchema = z.object({
  config: monitorConfigSchema,
  /** No entry for a source that is off. GitHub needs no check. */
  identities: z.object({
    linear: sendIdentitySchema.optional(),
    slack: sendIdentitySchema.optional(),
  }),
});
export type MonitorSettings = z.infer<typeof monitorSettingsSchema>;

/** Only these are tunable (R5-21); dispatch budgets are desktop-side (§4). */
export const hostCapsSchema = z.object({
  quietHours: z
    .object({ start: z.string(), end: z.string() })
    .nullable()
    .default({ start: '21:45', end: '08:00' }),
  maxPushesPerDay: z.number().int().min(0).default(5),
  digestPushAtQuietEnd: z.boolean().default(false), // opt-in "digest ready" push
});
export type HostCaps = z.infer<typeof hostCapsSchema>;

/** Constants, not settings (R5-21). */
export const HOST_TZ = 'America/Toronto';
export const MAX_PUSHES_PER_HOUR = 3;
export const MAX_PUSHES_PER_SUBJECT_PER_HOUR = 1;
export const COALESCE_WINDOW_MINUTES = 10;
export const MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR = 10;
export const MAX_TRIAGE_RUNS_PER_HOUR = 20;
export const MAX_TRIAGE_USD_PER_DAY = 1;
/** The CLI's own budget for one run, and what a run whose cost is unknown counts as. */
export const MAX_TRIAGE_USD_PER_RUN = 0.05;
export const TEST_PUSH_SLOT = { weekday: 2, time: '11:00' } as const; // Tuesday, HOST_TZ

const sourceStatus = z.object({
  enabled: z.boolean(),
  paused: z.boolean(),
  lastPollAt: z.number().int().nullable(),
  lastOkAt: z.number().int().nullable(),
  effectiveIntervalMs: z.number().int(), // after X-Poll-Interval / Retry-After
  error: z.enum(['auth_expired', 'rate_limited', 'network', 'config']).nullable(),
  capped: z.boolean(),
});

export const monitorStatusSchema = z.object({
  github: sourceStatus,
  linear: sourceStatus,
  slack: sourceStatus,
  triage: z.object({
    runsThisHour: z.number().int(),
    usdToday: z.number(),
    lastOkAt: z.number().int().nullable(),
    consecutiveFailures: z.number().int(),
    capped: z.boolean(),
    error: z.enum(['auth_expired', 'rate_limited', 'unavailable', 'invalid_output']).nullable(),
  }),
  push: z.object({
    activeSubscriptions: z.number().int(),
    lastPushOkAt: z.number().int().nullable(),
    consecutiveFailures: z.number().int(),
    pushesToday: z.number().int(),
    pushesThisWeek: z.number().int(),
  }),
  host: z.object({
    version: z.string(),
    apiVersion: z.string(),
    schemaVersion: z.number().int(),
    paused: z.boolean(),
    rebootRequiredSince: z.number().int().nullable(),
    diskFreeBytes: z.number().int(),
    versionsLockAgeDays: z.number().int(),
    tailnet: z.enum(['ok', 'down', 'unknown']),
    devServerActive: z.boolean(),
  }),
});
export type MonitorStatus = z.infer<typeof monitorStatusSchema>;

export const heartbeatSchema = z.object({
  hostTime: z.number().int(),
  paused: z.boolean(),
  deadMan: z.enum(['ok', 'fail', 'unset']),
  lastDeadManAt: z.number().int().nullable(),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

/** Written by O-01's root timer to state/tailnet-status.json; read by E-06 (R5-18). */
export const tailnetStatusSchema = z.object({
  at: z.number().int(),
  backendState: z.string(),
  tagged: z.boolean(),
  keyExpired: z.boolean(),
  serveMappingPresent: z.boolean(),
});
export type TailnetStatus = z.infer<typeof tailnetStatusSchema>;

export type HostCheckClass = 'liveness' | 'degraded';

/** The only paging policy (§3.5 table; R3-7, R4-22). E-06 implements the checks. */
export const HOST_CHECKS = {
  server_unhealthy: 'liveness', // no ping at all
  credential_rejected: 'liveness', // source, triage, Sentinel, VAPID
  disk_low: 'liveness', // root < 10 GB or state < 1 GB
  tailnet_down: 'liveness', // a missing or stale tailnet-status.json counts as down
  push_broken: 'liveness', // no subscription, or weekly test unacked, for 24 h
  source_silent: 'liveness', // no successful poll for 60 minutes
  push_send_failing: 'degraded',
  triage_failing: 'degraded', // rate_limited, unavailable, invalid_output
  source_error_recent: 'degraded', // younger than 60 minutes
  source_behind: 'degraded', // 3x its effective interval
  reboot_required: 'degraded',
  versions_lock_old: 'degraded', // over 60 days
  dev_server_inactive: 'degraded',
} as const satisfies Record<string, HostCheckClass>;
