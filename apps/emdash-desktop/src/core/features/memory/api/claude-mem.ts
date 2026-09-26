import { z } from 'zod';

/**
 * The shapes Ninebrains reads out of another tool's data directory.
 *
 * claude-mem (`thedotmack/claude-mem`) keeps its state in `~/.claude-mem`. We do
 * not own that format, so every schema here is deliberately **lenient**: unknown
 * keys pass through untouched, every field we do not strictly need is optional,
 * and a file we cannot parse is a reason to do nothing rather than an error. A
 * claude-mem release that renames a field must leave Ninebrains inert, never
 * writing a settings file it no longer understands.
 *
 * Verified against claude-mem 13.25.2.
 */

/**
 * Environment, structurally. `api/` is the portable layer and compiles under the
 * browser tsconfig, where `NodeJS.ProcessEnv` does not exist; `process.env`
 * satisfies this shape, so `node/` can pass it straight through.
 */
export type EnvLike = Readonly<Record<string, string | undefined>>;

/** The observer providers claude-mem can run on, in the order we fail over. */
export const MEMORY_PROVIDERS = ['claude', 'gemini', 'openrouter'] as const;
export type MemoryProvider = (typeof MEMORY_PROVIDERS)[number];

export const memoryProviderSchema = z.enum(MEMORY_PROVIDERS);

export function isMemoryProvider(value: unknown): value is MemoryProvider {
  return typeof value === 'string' && (MEMORY_PROVIDERS as readonly string[]).includes(value);
}

/**
 * `settings.json`. A flat string map; we read four keys and preserve the rest
 * byte-for-byte on write, so a claude-mem setting we have never heard of
 * survives a failover untouched.
 */
export const claudeMemSettingsSchema = z.record(z.string(), z.unknown());
export type ClaudeMemSettings = z.infer<typeof claudeMemSettingsSchema>;

export const SETTING_PROVIDER = 'CLAUDE_MEM_PROVIDER';
export const SETTING_GEMINI_KEY = 'CLAUDE_MEM_GEMINI_API_KEY';
export const SETTING_OPENROUTER_KEY = 'CLAUDE_MEM_OPENROUTER_API_KEY';

/**
 * `observer-health.json`. `quotaCooldown.until` is authoritative: claude-mem's
 * own check is `until > now` (`loe()` in worker-service.cjs), so we use exactly
 * that rather than re-deriving a duration from `window`.
 */
export const observerHealthSchema = z.object({
  consecutiveFailures: z.number().optional(),
  lastErrorKind: z.string().nullish(),
  lastErrorProvider: z.string().nullish(),
  lastErrorMessage: z.string().nullish(),
  lastSuccessAt: z.number().nullish(),
  quotaCooldown: z
    .object({
      active: z.boolean().optional(),
      provider: z.string().optional(),
      until: z.number().optional(),
      window: z.string().optional(),
      message: z.string().optional(),
    })
    .nullish(),
});
export type ObserverHealth = z.infer<typeof observerHealthSchema>;

/**
 * `quota-cooldown.json`. Per-provider history. Unlike the health file these
 * entries carry no `until`, only when they were armed, so a caller supplies the
 * staleness horizon (see `RECENT_EXHAUSTION_MS`).
 */
export const quotaCooldownEntrySchema = z.object({
  provider: z.string(),
  message: z.string().optional(),
  window: z.string().optional(),
  armedAtMs: z.number(),
});
export type QuotaCooldownEntry = z.infer<typeof quotaCooldownEntrySchema>;

export const quotaCooldownFileSchema = z.array(quotaCooldownEntrySchema);

/**
 * How long an entry in `quota-cooldown.json` keeps a provider out of the running.
 *
 * The file has no expiry of its own, and a stale entry is not harmless: the one
 * that started this work sat there from 2026-09-22 because a **retired model**
 * (`gemini-2.5-flash-lite`, a 404) was misclassified as a quota error, and it
 * would have kept Gemini off the chain indefinitely. Six hours is long enough to
 * respect a real five-hour window and short enough that a misclassified entry
 * stops mattering by the next working session.
 */
export const RECENT_EXHAUSTION_MS = 6 * 60 * 60 * 1000;

/** Whether a provider has the credentials claude-mem needs to use it. */
export function hasCredentials(
  provider: MemoryProvider,
  settings: ClaudeMemSettings,
  env: EnvLike = {}
): boolean {
  const value = (key: string): string =>
    typeof settings[key] === 'string' ? (settings[key] as string).trim() : '';
  switch (provider) {
    // Claude authenticates through the Claude CLI's own login, not a key here.
    case 'claude':
      return true;
    case 'gemini':
      return value(SETTING_GEMINI_KEY).length > 0 || (env.GEMINI_API_KEY ?? '').trim().length > 0;
    case 'openrouter':
      return value(SETTING_OPENROUTER_KEY).length > 0;
  }
}

/** The provider claude-mem is configured to use right now. Defaults as it does. */
export function currentProvider(settings: ClaudeMemSettings): MemoryProvider {
  const raw = settings[SETTING_PROVIDER];
  return isMemoryProvider(raw) ? raw : 'claude';
}
