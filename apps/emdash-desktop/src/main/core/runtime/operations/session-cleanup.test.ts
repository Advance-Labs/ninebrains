import { hostRef, hostRefKey } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  type SessionCleanupDependencies,
} from './session-cleanup';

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
