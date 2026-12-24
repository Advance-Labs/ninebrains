import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import {
  collectLocalProcessTreeAsync,
  makeTmuxSessionName,
  tmuxArgs,
  tmuxSessionIdentity,
  type ProcessInfo,
} from '@emdash/core/services/pty/api';
import type { HasLiveChild } from './stall-watchdog';

export type ProcessProbe = {
  platform: NodeJS.Platform;
  /** `<session name> <pane pid>` lines from Ninebrains' tmux server; empty without one. */
  listPanes(): Promise<string>;
  descendants(pid: number): Promise<ProcessInfo[]>;
  /** Executable per pid; a pid that has exited is missing. */
  commands(pids: number[]): Promise<Map<number, string>>;
};

/**
 * Not work: Claude Code on macOS keeps a `caffeinate -i -t 300` child and respawns it every few
 * minutes, including while the session sits silent.
 */
const KEEP_AWAKE = new Set(['caffeinate']);

/** Gate slot leases (E-08). Injected: the gates slice owns them (`command-slots.ts`). */
export type GateLeases = {
  startTime(pid: number): string | undefined;
  /** Is this process holding a gate slot, or waiting for one? */
  isHolding(pid: number, startTime: string): boolean;
};

const systemProbe: ProcessProbe = {
  platform: process.platform,
  listPanes: () =>
    new Promise((resolve) => {
      execFile(
        'tmux',
        tmuxArgs(['list-panes', '-a', '-F', '#{session_name} #{pane_pid}']),
        { encoding: 'utf8', timeout: 2000 },
        (error, stdout) => resolve(error ? '' : stdout)
      );
    }),
  descendants: async (pid) => (await collectLocalProcessTreeAsync(pid)).descendants,
  commands: (pids) =>
    new Promise((resolve) => {
      execFile(
        'ps',
        ['-p', pids.join(','), '-o', 'pid=,comm='],
        { encoding: 'utf8', timeout: 2000 },
        (_error, stdout) =>
          resolve(
            new Map(
              [...stdout.matchAll(/^\s*(\d+)\s+(.+)$/gm)].map((m) => [Number(m[1]), m[2]!.trim()])
            )
          )
      );
    }),
};

/**
 * True when the session has a descendant that started after `startedAfter`. Older descendants are
 * the agent CLI and its MCP servers, which live as long as the session and say nothing about work.
 * A session with no root to look under is unknown, and unknown is busy. So is one whose process
 * tree, however old, holds or waits for a gate slot: a queued check is not a stall.
 * ponytail: ACP summaries carry no pid, so ACP sessions never stall. One agent process serves
 * several conversations and agent terminals hang off the ACP worker, so watching them needs a
 * has-live-child query from the ACP runtime.
 * ponytail: a command started before the last output and silent ever since is not seen; track
 * tool calls from hooks if that produces false stalls.
 */
export function createLiveChildProbe(
  leases: GateLeases,
  probe: ProcessProbe = systemProbe
): HasLiveChild {
  // Reading a start time runs `ps` on macOS: once per process, not once per tick.
  const startTimes = new Map<string, string>();
  const holdsLease = (pid: number, seenAs = ''): boolean => {
    const key = `${pid} ${seenAs}`;
    const start = (seenAs && startTimes.get(key)) || leases.startTime(pid);
    if (!start) return false;
    if (seenAs) startTimes.set(key, start);
    return leases.isHolding(pid, start);
  };
  return async (session, startedAfter) => {
    // No `ps` on Windows: unknown is treated as busy, never as stalled.
    if (probe.platform === 'win32') return true;
    // Under tmux the agent hangs off the tmux server, not off the PTY client we spawned.
    const hash = makeTmuxSessionName(
      tmuxSessionIdentity('conversation', session.conversationId)
    ).slice(-11);
    const panePids = (await probe.listPanes())
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter(([name]) => name?.endsWith(hash))
      .map(([, pid]) => Number(pid));
    const roots = [session.pid, ...panePids].filter((pid): pid is number => !!pid);
    if (roots.length === 0) return true;
    for (const root of roots) {
      const children = await probe.descendants(root);
      if (holdsLease(root) || children.some((c) => holdsLease(c.pid, c.startTime))) return true;
      // An unreadable start time or command counts: better a missed stall than a false one.
      const fresh = children.filter((c) => !(Date.parse(c.startTime ?? '') < startedAfter));
      if (fresh.length === 0) continue;
      const commands = await probe.commands(fresh.map((c) => c.pid));
      if (fresh.some((c) => !KEEP_AWAKE.has(basename(commands.get(c.pid) ?? '')))) return true;
    }
    return false;
  };
}
