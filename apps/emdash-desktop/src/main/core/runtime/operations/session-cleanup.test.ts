import { hostRef, hostRefKey } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionClientsResolver,
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  type SessionCleanupDependencies,
} from './session-cleanup';

describe('choosing the runtimes that hold a task', () => {
  const host = hostRef('remote', 'zephyr');
  const local = { name: 'local' };
  const resolver = (mode: string, client: () => Promise<unknown>) =>
    createSessionClientsResolver({
      catalogs: { modeForHost: async () => mode },
      runtimes: { client },
      local,
    } as never);

  it.each(['local', 'unsupported'])('uses the workers of this app for a %s host', async (mode) => {
    const client = vi.fn();
    expect(await resolver(mode, client)(host)).toBe(local);
    expect(client).not.toHaveBeenCalled();
  });

  it.each(['shared', 'unreachable'])('uses the runtimes of a %s host', async (mode) => {
    const remote = { name: 'remote' };
    expect(await resolver(mode, async () => ok(remote))(host)).toBe(remote);
  });

  it('fails, and asks nothing of this app, when the shared host is offline', async () => {
    const offline = resolver('unreachable', async () =>
      err({ type: 'host-unavailable', message: 'Zephyr is offline' })
    );
    await expect(offline(host)).rejects.toThrow('Zephyr is offline');
  });
});

describe('stopping the sessions of a deleted task', () => {
  it('asks for the runtimes of the host the task is on', async () => {
    const host = hostRef('remote', 'zephyr');
    const terminate = vi.fn(async () => ok());
    const remove = vi.fn(async () => ok());
    const kill = vi.fn(async () => ok());
    const dependencies = {
      getAcpRuntimeClient: vi.fn(async () => ({ terminate })),
      getTuiAgentsRuntimeClient: vi.fn(async () => ({ delete: remove })),
      getTerminalsRuntimeClient: vi.fn(async () => ({ kill })),
      getProjectTerminals: () => undefined,
    };
    const scope = { taskId: 'task-1', projectId: 'project-1', hostRef: hostRefKey(host) };
    const targets = {
      acpConversationIds: ['chat'],
      tuiConversationIds: ['tui'],
      terminalSessionIds: ['terminal'],
      tmuxSessionIdentities: [],
    };
    const injected = dependencies as unknown as SessionCleanupDependencies;

    await killLifecycleAcpSessions(injected, {} as never, scope, targets);
    await killLifecycleTerminalSessions(
      injected,
      {} as never,
      scope,
      { workspacePath: '/worktrees/ws-1' },
      targets
    );

    expect(dependencies.getAcpRuntimeClient).toHaveBeenCalledWith(host);
    expect(dependencies.getTuiAgentsRuntimeClient).toHaveBeenCalledWith(host);
    expect(dependencies.getTerminalsRuntimeClient).toHaveBeenCalledWith(host);
    expect(terminate).toHaveBeenCalledWith({ conversationId: 'chat' });
    expect(remove).toHaveBeenCalledWith({ conversationId: 'tui' });
    expect(kill).toHaveBeenCalledOnce();
  });
});
