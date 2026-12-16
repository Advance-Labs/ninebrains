import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalsWireController } from './wire-controller';

describe('terminals on a shared host', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;
  const start = vi.fn();
  const kill = vi.fn(async () => ok<void>());

  beforeEach(async () => {
    vi.clearAllMocks();
    start.mockResolvedValue(ok(undefined));
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
    shared.seedWorktree('ws-1', { owned: true });
    await shared.seedTask('task-1', 'ws-1');
  });
  afterEach(() => fixture.close());

  function controller() {
    const identity = {
      projectId: 'project-1',
      workspaceId: 'ws-1',
      host: shared.host,
      path: '/worktrees/ws-1',
    };
    return createTerminalsWireController({
      db: fixture.db,
      catalogs: shared.catalogs,
      logger: { warn: vi.fn() } as never,
      projects: { requireAttached: () => ok({} as never) },
      settings: { get: async () => ({ defaultShell: 'system' }) } as never,
      telemetry: { capture: vi.fn() } as never,
      terminalShell: { getColorEnv: async () => ({}) },
      sessionLaunchContexts: {
        resolve: async () => ok({ workspace: identity, tmux: true, env: {} }),
      } as never,
      resolveSessionGitCredentials: async () => undefined,
      runtimes: { client: async () => ok({ terminals: { start, kill } }) } as never,
      workspaceIdentity: { resolve: async () => identity },
    });
  }

  const create = () =>
    controller().call('create', {
      id: 'terminal-1',
      projectId: 'project-1',
      taskId: 'task-1',
      name: 'Terminal 1',
    });
  const rename = () => controller().call('rename', { terminalId: 'terminal-1', name: 'Build' });
  const remove = () =>
    controller().call('delete', {
      projectId: 'project-1',
      taskId: 'task-1',
      terminalId: 'terminal-1',
    });
  const row = () =>
    fixture.sqlite.prepare(`SELECT name FROM terminals WHERE id = 'terminal-1'`).get();
  const record = () => shared.gateway.snapshot(shared.host).terminals['terminal-1'];
  const offline = { success: false, error: { type: 'shared-host-unreachable' } };

  it('creates, renames and deletes on the host and locally', async () => {
    expect(await create()).toMatchObject({ success: true });
    expect(record()).toMatchObject({ name: 'Terminal 1', shellId: 'system', taskId: 'task-1' });
    expect(row()).toEqual({ name: 'Terminal 1' });

    expect(await rename()).toMatchObject({ success: true });
    expect(record()?.name).toBe('Build');
    expect(row()).toEqual({ name: 'Build' });

    expect(await remove()).toMatchObject({ success: true });
    expect(record()).toBeUndefined();
    expect(row()).toBeUndefined();
    expect(kill).toHaveBeenCalledOnce();
  });

  it('accepts a row the host sync delivered first', async () => {
    const createRecord = shared.gateway.createTerminal;
    shared.gateway.createTerminal = async (host, input) => {
      fixture.sqlite.exec(
        `INSERT INTO terminals (id, project_id, task_id, name, shell_id)
         VALUES ('terminal-1', 'project-1', 'task-1', 'Terminal 1', 'system')`
      );
      return createRecord(host, input);
    };
    expect(await create()).toMatchObject({ success: true });
  });

  it('takes the terminal back when the host cannot start it', async () => {
    start.mockResolvedValue(err({ type: 'terminal-start-failed', message: 'no shell' }));
    expect(await create()).toMatchObject({ success: false });
    expect(record()).toBeUndefined();
    expect(row()).toBeUndefined();
  });

  it('changes nothing while the host is offline', async () => {
    await create();
    shared.gateway.setMode(shared.host, 'unreachable');
    expect(await rename()).toMatchObject(offline);
    expect(await remove()).toMatchObject(offline);
    expect(row()).toEqual({ name: 'Terminal 1' });
    expect(kill).not.toHaveBeenCalled();
  });

  it('starts nothing while the host is offline', async () => {
    shared.gateway.setMode(shared.host, 'unreachable');
    expect(await create()).toMatchObject(offline);
    expect(start).not.toHaveBeenCalled();
    expect(row()).toBeUndefined();
  });

  it('keeps terminals local when the server has no catalog', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    await create();
    await rename();
    expect(record()).toBeUndefined();
    expect(row()).toEqual({ name: 'Build' });
    await remove();
    expect(row()).toBeUndefined();
  });
});
