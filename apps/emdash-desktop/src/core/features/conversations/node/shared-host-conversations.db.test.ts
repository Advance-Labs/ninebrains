import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversation } from './createConversation';
import { deleteConversation } from './deleteConversation';
import { linkConversationToTask } from './link-conversation-to-task';

describe('conversations on a shared host', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;
  const host = {
    create: vi.fn(async (input: object) => ok(input)),
    delete: vi.fn(async () => ok<void>()),
  };
  const runtimes = {
    client: async () =>
      ok({ conversations: host, acp: { terminate: async () => ok() }, tuiAgents: {} }),
  } as never;

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
    await shared.seedTask('task-1', 'repo-1');
    await shared.seedTask('task-2', 'repo-1');
  });
  afterEach(() => fixture.close());

  const create = (type: 'acp' | 'pty' = 'acp') =>
    createConversation(
      {
        id: 'conv-1',
        projectId: 'project-1',
        taskId: 'task-1',
        provider: 'claude',
        title: 'C',
        type,
      },
      {
        db: fixture.db,
        catalogs: shared.catalogs,
        telemetry: { capture: vi.fn() },
        taskSessions: { getTask: () => undefined },
        withCompensation: async ({ action, compensate }) => {
          try {
            return await action();
          } catch (error) {
            await compensate();
            throw error;
          }
        },
        runtimes,
        hostIsReachable: () => true,
        workspaceIdentity: { resolve: async () => ({ host: shared.host, path: '/repo' }) },
      }
    );
  const link = () => shared.gateway.snapshot(shared.host).conversationLinks['conv-1'];
  const row = () =>
    fixture.sqlite.prepare(`SELECT task_id FROM conversations WHERE id = 'conv-1'`).get();

  it('links a new conversation on the host', async () => {
    await create();
    expect(link()).toMatchObject({ taskId: 'task-1', isInitialConversation: false });
    expect(row()).toEqual({ task_id: 'task-1' });
  });

  it('takes the host record back when the link is refused', async () => {
    shared.gateway.failNext({ type: 'rejected', message: 'The task is gone' });
    await expect(create()).rejects.toThrow('The task is gone');
    expect(host.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(row()).toBeUndefined();
  });

  it('takes the link and the record back when the agent cannot start', async () => {
    await expect(create('pty')).rejects.toThrow();
    expect(link()).toBeUndefined();
    expect(host.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(row()).toBeUndefined();
  });

  it('creates nothing while the host is offline', async () => {
    shared.gateway.setMode(shared.host, 'unreachable');
    await expect(create()).rejects.toThrow('Zephyr is offline');
    expect(host.create).not.toHaveBeenCalled();
  });

  it('moves a link on the host, and refuses while offline', async () => {
    await create();
    const move = (taskId: string) =>
      linkConversationToTask(fixture.db, shared.catalogs, {
        conversationId: 'conv-1',
        projectId: 'project-1',
        taskId,
      });
    await move('task-2');
    expect(link()?.taskId).toBe('task-2');
    expect(row()).toEqual({ task_id: 'task-2' });
    shared.gateway.setMode(shared.host, 'unreachable');
    await expect(move('task-1')).rejects.toThrow('Zephyr is offline');
    expect(row()).toEqual({ task_id: 'task-2' });
  });

  it('drops the link when the conversation is deleted', async () => {
    await create();
    await deleteConversation(
      fixture.db,
      runtimes,
      shared.catalogs,
      'project-1',
      'task-1',
      'conv-1',
      { capture: vi.fn() }
    );
    expect(link()).toBeUndefined();
  });

  it('links only locally when the server has no catalog', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    await create();
    expect(link()).toBeUndefined();
    expect(row()).toEqual({ task_id: 'task-1' });
  });
});
