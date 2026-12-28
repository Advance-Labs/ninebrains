import { makeTmuxSessionName, tmuxSessionIdentity } from '@emdash/core/services/pty/api';
import { describe, expect, it } from 'vitest';
import { createLiveChildProbe, type ProcessProbe } from './live-child';

const since = Date.parse('Thu Dec 24 10:00:00 2026');
const old = { pid: 2, ppid: 1, startTime: 'Thu Dec 24 09:00:00 2026' };
const fresh = { pid: 3, ppid: 1, startTime: 'Thu Dec 24 10:05:00 2026' };

function probe(
  children: Record<number, (typeof old)[]>,
  panes = '',
  commands: [number, string][] = []
): ProcessProbe {
  return {
    platform: 'darwin',
    listPanes: async () => panes,
    descendants: async (pid) => children[pid] ?? [],
    commands: async () => new Map(commands),
  };
}

const noLeases = { startTime: () => undefined, isHolding: () => false };

describe('createLiveChildProbe', () => {
  const session = { conversationId: 'c1', pid: 10 };

  it('ignores children as old as the session, such as MCP servers', async () => {
    expect(await createLiveChildProbe(noLeases, probe({ 10: [old] }))(session, since)).toBe(false);
    expect(await createLiveChildProbe(noLeases, probe({ 10: [old, fresh] }))(session, since)).toBe(
      true
    );
  });

  it("ignores Claude Code's keep-awake helper, respawned while it sits silent", async () => {
    const only = probe({ 10: [fresh] }, '', [[3, '/usr/bin/caffeinate']]);
    expect(await createLiveChildProbe(noLeases, only)(session, since)).toBe(false);
    const working = probe({ 10: [fresh, { ...fresh, pid: 4 }] }, '', [
      [3, 'caffeinate'],
      [4, '/bin/zsh'],
    ]);
    expect(await createLiveChildProbe(noLeases, working)(session, since)).toBe(true);
  });

  it('counts a session with no known process root, such as ACP, as busy', async () => {
    // An ACP session has no pid and no tmux pane, yet may be running a long quiet command.
    const has = createLiveChildProbe(noLeases, probe({ 10: [fresh] }));
    expect(await has({ conversationId: 'acp' }, since)).toBe(true);
  });

  it("looks under the conversation's tmux pane", async () => {
    const name = makeTmuxSessionName(tmuxSessionIdentity('conversation', 'c1'), 'repo');
    const has = createLiveChildProbe(
      noLeases,
      probe({ 77: [fresh] }, `other-0000000000 5\n${name} 77\n`)
    );
    expect(await has(session, since)).toBe(true);
    expect(await has({ conversationId: 'c2', pid: 10 }, since)).toBe(false);
  });
});
