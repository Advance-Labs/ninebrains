import { comparisonKeyForAbsolutePath } from '#primitives/path/api';
import type { TerminalKey, TerminalSessionState } from './schemas';

/**
 * Stable for a terminal on this host, whichever desktop asks. Desktops disagree about the host
 * ref, and may disagree about the project and task ids in `key.id`, so only the workspace path
 * and the terminal id count.
 */
export function terminalSessionKey(key: TerminalKey): string {
  const leaf = key.id.slice(key.id.lastIndexOf(':') + 1) || key.id;
  return `terminal:${comparisonKeyForAbsolutePath(key.workspace.path)}:${leaf}`;
}

/**
 * Finds a live session by `terminalSessionKey`. Servers older than 9.1 index the list by a
 * desktop-specific key, so this falls back to each record's own `key`.
 */
export function findTerminalSession(
  sessions: Readonly<Record<string, TerminalSessionState>>,
  sessionKey: string
): TerminalSessionState | undefined {
  return (
    sessions[sessionKey] ??
    Object.values(sessions).find((session) => terminalSessionKey(session.key) === sessionKey)
  );
}
