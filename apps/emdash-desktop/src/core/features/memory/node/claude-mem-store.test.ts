import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeMemPaths,
  clearCooldownFor,
  isClaudeMemInstalled,
  readCooldowns,
  readHealth,
  readSettings,
  writeProvider,
} from './claude-mem-store';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture(settings?: unknown): ReturnType<typeof claudeMemPaths> {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-mem-'));
  dirs.push(dir);
  const paths = claudeMemPaths({ CLAUDE_MEM_DATA_DIR: dir } as NodeJS.ProcessEnv);
  if (settings !== undefined) {
    writeFileSync(paths.settings, JSON.stringify(settings, null, 2), { mode: 0o600 });
  }
  return paths;
}

describe('locating claude-mem', () => {
  it('honours CLAUDE_MEM_DATA_DIR, as claude-mem does', () => {
    const paths = claudeMemPaths({ CLAUDE_MEM_DATA_DIR: '/somewhere' } as NodeJS.ProcessEnv);
    expect(paths.settings).toBe('/somewhere/settings.json');
  });

  it('falls back to ~/.claude-mem', () => {
    const paths = claudeMemPaths({} as NodeJS.ProcessEnv);
    expect(paths.dir.endsWith('.claude-mem')).toBe(true);
  });

  it('reports not-installed when there is no settings file', () => {
    expect(isClaudeMemInstalled(fixture())).toBe(false);
    expect(isClaudeMemInstalled(fixture({ CLAUDE_MEM_PROVIDER: 'claude' }))).toBe(true);
  });
});

describe('reading', () => {
  it('returns null rather than throwing on a half-written file', () => {
    const paths = fixture();
    writeFileSync(paths.settings, '{"CLAUDE_MEM_PROVI');
    expect(readSettings(paths)).toBeNull();
  });

  it('returns null for a missing health file and [] for missing cooldowns', () => {
    const paths = fixture();
    expect(readHealth(paths)).toBeNull();
    expect(readCooldowns(paths)).toEqual([]);
  });

  it('keeps unknown keys, so a newer claude-mem still parses', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'claude', SOME_FUTURE_KEY: 'x' });
    expect(readSettings(paths)).toMatchObject({ SOME_FUTURE_KEY: 'x' });
  });
});

describe('writeProvider', () => {
  it('changes only the provider, preserving key order and unknown keys', () => {
    const original = {
      CLAUDE_MEM_MODEL: 'sonnet',
      CLAUDE_MEM_PROVIDER: 'claude',
      CLAUDE_MEM_GEMINI_API_KEY: 'secret',
      A_FUTURE_SETTING: { nested: true },
    };
    const paths = fixture(original);
    expect(writeProvider('gemini', 'claude', paths)).toEqual({ ok: true });

    const after = JSON.parse(readFileSync(paths.settings, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(after)).toEqual(Object.keys(original));
    expect(after.CLAUDE_MEM_PROVIDER).toBe('gemini');
    expect(after.CLAUDE_MEM_GEMINI_API_KEY).toBe('secret');
    expect(after.A_FUTURE_SETTING).toEqual({ nested: true });
  });

  it('is a compare-and-set: it refuses when the provider changed underneath', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'openrouter' });
    const outcome = writeProvider('gemini', 'claude', paths);
    expect(outcome).toMatchObject({ ok: false, reason: 'changed-underneath' });
    // The user's own choice is left exactly as it was.
    expect(readSettings(paths)).toMatchObject({ CLAUDE_MEM_PROVIDER: 'openrouter' });
  });

  it('reports unreadable instead of creating a settings file from nothing', () => {
    const paths = fixture();
    expect(writeProvider('gemini', 'claude', paths)).toMatchObject({
      ok: false,
      reason: 'unreadable',
    });
    expect(isClaudeMemInstalled(paths)).toBe(false);
  });

  it('preserves the file mode and never loosens it: the file holds API keys', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'claude' });
    chmodSync(paths.settings, 0o600);
    expect(writeProvider('gemini', 'claude', paths)).toEqual({ ok: true });
    expect(statSync(paths.settings).mode & 0o777).toBe(0o600);
  });

  it('leaves no temp file behind', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'claude' });
    writeProvider('gemini', 'claude', paths);
    const leftovers = readFileSync(paths.settings, 'utf8');
    expect(leftovers.endsWith('\n')).toBe(true);
    expect(() => statSync(`${paths.settings}.ninebrains-${process.pid}.tmp`)).toThrow();
  });
});

describe('clearCooldownFor', () => {
  const health = (provider: string) => ({
    consecutiveFailures: 8,
    quotaCooldown: { active: true, provider, until: Date.now() + 60_000, window: 'seven_day' },
    lastErrorProvider: provider,
  });

  it('clears a cooldown armed by the provider we left, so the observer resumes', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'gemini' });
    writeFileSync(paths.health, JSON.stringify(health('claude'), null, 2));
    expect(clearCooldownFor('claude', paths)).toEqual({ ok: true });
    const after = JSON.parse(readFileSync(paths.health, 'utf8')) as Record<string, unknown>;
    expect(after.quotaCooldown).toBeNull();
    // Everything else about the health file is left as claude-mem wrote it.
    expect(after.consecutiveFailures).toBe(8);
    expect(after.lastErrorProvider).toBe('claude');
  });

  it('refuses to clear a cooldown belonging to a different provider', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'gemini' });
    writeFileSync(paths.health, JSON.stringify(health('openrouter'), null, 2));
    expect(clearCooldownFor('claude', paths)).toMatchObject({
      ok: false,
      reason: 'changed-underneath',
    });
    const after = JSON.parse(readFileSync(paths.health, 'utf8')) as Record<string, unknown>;
    expect(after.quotaCooldown).not.toBeNull();
  });

  it('is a no-op when there is nothing to clear', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'gemini' });
    writeFileSync(paths.health, JSON.stringify({ quotaCooldown: null }));
    expect(clearCooldownFor('claude', paths)).toEqual({ ok: true });
  });

  it('reports unreadable rather than inventing a health file', () => {
    const paths = fixture({ CLAUDE_MEM_PROVIDER: 'gemini' });
    expect(clearCooldownFor('claude', paths)).toMatchObject({ ok: false, reason: 'unreadable' });
  });
});
