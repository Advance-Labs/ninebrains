import { execFile } from 'node:child_process';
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
};

/**
 * True when the session has a descendant that started after `startedAfter`. Older descendants are
 * the agent CLI and its MCP servers, which live as long as the session and say nothing about work.
 * A session with no root to look under is unknown, and unknown is busy.
 * ponytail: ACP summaries carry no pid, so ACP sessions never stall. One agent process serves
 * several conversations and agent terminals hang off the ACP worker, so watching them needs a
 * has-live-child query from the ACP runtime.
 * ponytail: a command started before the last output and silent ever since is not seen; track
 * tool calls from hooks if that produces false stalls.
 */
export function createLiveChildProbe(probe: ProcessProbe = systemProbe): HasLiveChild {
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
      // An unreadable start time counts as new: better a missed stall than a false one.
      if (children.some((c) => !(Date.parse(c.startTime ?? '') < startedAfter))) return true;
    }
    return false;
  };
}
