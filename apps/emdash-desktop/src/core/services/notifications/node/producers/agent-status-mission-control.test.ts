import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { publishAgentNotification } from './agent-status-producer';

vi.mock('@core/primitives/app-identity/api/fork-flags', () => ({ MISSION_CONTROL_ENABLED: true }));

const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ name: 'Task' }] }) }) }),
} as unknown as AppDb;

const base = { conversationId: 'c1', projectId: 'p1', taskId: 't1', timestamp: 1 };

describe('agent notifications with Mission Control on', () => {
  it('drops agent-attention and keeps agent-complete with its sound', async () => {
    const publish = vi.fn(() => 'id');
    const attention: AgentEvent = {
      ...base,
      type: 'notification',
      payload: { notificationType: 'permission_prompt' },
    };
    await publishAgentNotification({ publish }, attention, db, () => 'Claude');
    expect(publish).not.toHaveBeenCalled();

    const stop: AgentEvent = { ...base, type: 'stop', payload: {} };
    await publishAgentNotification({ publish }, stop, db, () => 'Claude');
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent-complete', sound: 'task_complete' })
    );
  });
});
