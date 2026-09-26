import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  SETTING_PROVIDER,
  claudeMemSettingsSchema,
  observerHealthSchema,
  quotaCooldownFileSchema,
  type ClaudeMemSettings,
  type MemoryProvider,
  type ObserverHealth,
  type QuotaCooldownEntry,
} from '../api/claude-mem';

/**
 * Reading and writing another tool's data directory.
 *
 * Every read is best-effort and returns null rather than throwing: claude-mem
 * may not be installed, may be mid-write, or may be a version whose files we do
 * not recognise, and none of those is an error for Ninebrains. The single write
 * is deliberately narrow — one key, atomically, only when the file on disk still
 * says what we based the decision on.
 */

export interface ClaudeMemPaths {
  readonly dir: string;
  readonly settings: string;
  readonly health: string;
  readonly cooldowns: string;
}

/** `CLAUDE_MEM_DATA_DIR` wins, as it does for claude-mem itself; else `~/.claude-mem`. */
export function claudeMemPaths(env: NodeJS.ProcessEnv = process.env): ClaudeMemPaths {
  const dir = (env.CLAUDE_MEM_DATA_DIR ?? '').trim() || path.join(homedir(), '.claude-mem');
  return {
    dir,
    settings: path.join(dir, 'settings.json'),
    health: path.join(dir, 'observer-health.json'),
    cooldowns: path.join(dir, 'quota-cooldown.json'),
  };
}

/**
 * Whether claude-mem is installed for this user. The settings file is the
 * signal: the directory alone can survive an uninstall, and without settings
 * there is no provider to manage.
 */
export function isClaudeMemInstalled(paths = claudeMemPaths()): boolean {
  return existsSync(paths.settings);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // Missing, unreadable, or a half-written file we caught mid-save.
    return null;
  }
}

export function readSettings(paths = claudeMemPaths()): ClaudeMemSettings | null {
  const parsed = claudeMemSettingsSchema.safeParse(readJson(paths.settings));
  return parsed.success ? parsed.data : null;
}

export function readHealth(paths = claudeMemPaths()): ObserverHealth | null {
  const parsed = observerHealthSchema.safeParse(readJson(paths.health));
  return parsed.success ? parsed.data : null;
}

export function readCooldowns(paths = claudeMemPaths()): QuotaCooldownEntry[] {
  const parsed = quotaCooldownFileSchema.safeParse(readJson(paths.cooldowns));
  return parsed.success ? parsed.data : [];
}

/**
 * Clears the cooldown left behind by the provider we just switched away from.
 *
 * This is about telling the user the truth, not about unblocking anything.
 * `quotaCooldown` drives claude-mem's session-start banner — `loe()` in
 * worker-service.cjs is read by `lae()`, which builds the red "claude-mem can't
 * save memories right now" string. It does **not** gate observation: a live
 * worker records happily with a cooldown armed for a provider it is no longer
 * using. So leaving it set after a successful failover means the user is warned
 * that memory is down while it is in fact recording on the new provider.
 *
 * Narrow on purpose: we clear it only when it names `provider`, so a cooldown
 * armed by the provider we just moved *to* is left alone.
 */
export function clearCooldownFor(provider: MemoryProvider, paths = claudeMemPaths()): WriteOutcome {
  const raw = readJson(paths.health);
  if (raw === null || typeof raw !== 'object') return { ok: false, reason: 'unreadable' };

  const health = raw as Record<string, unknown>;
  const cooldown = health.quotaCooldown;
  if (cooldown === null || typeof cooldown !== 'object') return { ok: true };
  if ((cooldown as { provider?: unknown }).provider !== provider) {
    return {
      ok: false,
      reason: 'changed-underneath',
      detail: 'cooldown belongs to another provider',
    };
  }

  const temp = `${paths.health}.ninebrains-${process.pid}.tmp`;
  try {
    const mode = statSync(paths.health).mode & 0o777;
    writeFileSync(temp, `${JSON.stringify({ ...health, quotaCooldown: null }, null, 2)}\n`, {
      mode,
    });
    chmodSync(temp, mode);
    renameSync(temp, paths.health);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export type WriteOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'unreadable' | 'changed-underneath' | 'failed';
      readonly detail?: string;
    };

/**
 * Points claude-mem at `provider`, and changes nothing else.
 *
 * - **Key order and unknown keys survive.** We re-serialise the object we read,
 *   so a claude-mem setting this version of Ninebrains has never heard of comes
 *   back out byte-identical in the same position.
 * - **`expectFrom` is a compare-and-set.** The decision was made from a snapshot;
 *   if the user or claude-mem changed the provider since, we abort rather than
 *   overwrite their choice.
 * - **Atomic.** Write a sibling temp file, then rename, so a crash mid-write
 *   cannot leave claude-mem with a truncated settings file.
 * - **The mode is preserved, never loosened.** The file holds API keys.
 */
export function writeProvider(
  provider: MemoryProvider,
  expectFrom: MemoryProvider,
  paths = claudeMemPaths()
): WriteOutcome {
  const current = readSettings(paths);
  if (!current) return { ok: false, reason: 'unreadable' };

  const onDisk =
    typeof current[SETTING_PROVIDER] === 'string' ? current[SETTING_PROVIDER] : 'claude';
  if (onDisk !== expectFrom) {
    return { ok: false, reason: 'changed-underneath', detail: `found ${String(onDisk)}` };
  }

  const next = { ...current, [SETTING_PROVIDER]: provider };
  const temp = `${paths.settings}.ninebrains-${process.pid}.tmp`;
  try {
    const mode = statSync(paths.settings).mode & 0o777;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode });
    chmodSync(temp, mode);
    renameSync(temp, paths.settings);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
