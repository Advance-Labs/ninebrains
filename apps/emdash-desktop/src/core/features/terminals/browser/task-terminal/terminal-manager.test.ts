import { observable, runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';

const createTerminal = vi.hoisted(() => vi.fn());
const listTerminals = vi.hoisted(() => vi.fn());
const hydrateTerminal = vi.hoisted(() => vi.fn());
const renameTerminal = vi.hoisted(() => vi.fn());
const deleteTerminal = vi.hoisted(() => vi.fn());
const frontendConnect = vi.hoisted(() => vi.fn());
const frontendDispose = vi.hoisted(() => vi.fn());
const getAppSettingValueSnapshot = vi.hoisted(() => vi.fn());

vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));

vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot,
}));

vi.mock('@core/features/terminals/api/browser/client', () => ({
  getTerminalsClient: async () => ({
    create: createTerminal,
    delete: deleteTerminal,
    list: listTerminals,
    hydrate: hydrateTerminal,
    rename: renameTerminal,
    takeControl,
    sendInput,
    resize,
    sessions: {},
  }),
}));

vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    constructor(readonly sessionId: string) {}

    connect = frontendConnect;
    dispose = frontendDispose;
  },
}));

vi.mock('@core/features/conversations/browser/acp/acp-chat-store', () => ({
  AcpChatStore: class {
    conversationId = '';
    dispose() {}
    bootstrap() {}
  },
}));

vi.mock('@core/features/conversations/browser/acp/acp-chat-panel', () => ({
  AcpChatPanel: () => null,
}));

const viewer = { viewerId: 'me', label: 'Windows PC' };
const takeControl = vi.hoisted(() => vi.fn());
const sendInput = vi.hoisted(() => vi.fn());
const resize = vi.hoisted(() => vi.fn());
const observeSessions = vi.hoisted(() => vi.fn());

vi.mock('@core/features/terminals/api/browser/pty/session-viewer', () => ({
  getSessionViewer: async () => viewer,
}));

vi.mock('@emdash/wire/state', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  remote: () => () => ({ states: { list: {} } }),
  observe: observeSessions,
}));

describe('TerminalManagerStore shared sessions', () => {
  const record = { id: 't1', projectId: 'p', taskId: 'task', name: 'T', shellId: 'system' };
  const key = { workspaceId: 'w', terminalId: 't1' };
  const controller = { viewerId: 'other', label: 'MacBook Pro', since: 1 };

  beforeEach(() => {
    for (const mock of [createTerminal, hydrateTerminal, takeControl, sendInput, resize])
      mock.mockReset();
    observeSessions.mockReset();
    listTerminals.mockResolvedValue({ success: true, data: [record] });
    hydrateTerminal.mockResolvedValue({ success: true, data: { key, sessionKey: 'sk' } });
    for (const mock of [takeControl, sendInput, resize])
      mock.mockResolvedValue({ success: true, data: undefined });
  });

  async function open(sessions: Record<string, unknown>) {
    const store = new TerminalManagerStore('p', 'task', undefined, true);
    store.list.setValue([record as never]);
    await store.hydrateTerminal('t1');
    await vi.waitFor(() => expect(observeSessions).toHaveBeenCalledOnce());
    observeSessions.mock.calls[0]?.[1]({ status: 'live', value: sessions });
    await Promise.resolve();
    await Promise.resolve();
    return store;
  }

  it('takes control before sending programmatic input', async () => {
    const store = await open({ sk: { cols: 80, rows: 24, startedAt: 1, controller } });
    await store.sendInput('t1', 'ls\r');
    expect(takeControl).toHaveBeenCalledExactlyOnceWith({ ...key, cols: 80, rows: 24, viewer });
    expect(sendInput).toHaveBeenCalledExactlyOnceWith({ ...key, data: 'ls\r' });
    expect(takeControl.mock.invocationCallOrder[0]).toBeLessThan(
      sendInput.mock.invocationCallOrder[0] ?? 0
    );
    store.dispose();
  });

  it('never takes control on a server without session control', async () => {
    const store = await open({ old: { cols: 80, rows: 24, startedAt: 1 } });
    await store.sendInput('t1', 'ls\r');
    expect(takeControl).not.toHaveBeenCalled();
    expect(sendInput).toHaveBeenCalledOnce();
    store.dispose();
  });

  it('passes the viewer when creating, but not when hydrating a hidden terminal', async () => {
    const store = await open({});
    expect(hydrateTerminal.mock.calls[0]?.[0]).not.toHaveProperty('viewer');
    const params = { id: 't2', projectId: 'p', taskId: 'task', name: 'T2' };
    createTerminal.mockResolvedValue({
      success: true,
      data: { terminal: { ...params, shellId: 'system' }, key, sessionKey: 'sk2' },
    });
    await store.createTerminal(params);
    expect(createTerminal).toHaveBeenCalledWith({ ...params, viewer });
    store.dispose();
  });
});

describe('TerminalManagerStore session hydration', () => {
  beforeEach(() => {
    createTerminal.mockReset();
    listTerminals.mockReset();
    hydrateTerminal.mockReset();
    renameTerminal.mockReset();
    deleteTerminal.mockReset();
    frontendConnect.mockReset();
    frontendDispose.mockReset();
    getAppSettingValueSnapshot.mockReset();

    createTerminal.mockImplementation(async (input) => ({
      success: true,
      data: {
        terminal: { ...input, shellId: input.shell ?? 'system' },
        key: { workspaceId: 'workspace-1', terminalId: input.id },
      },
    }));
    listTerminals.mockResolvedValue({ success: true, data: [] });
    hydrateTerminal.mockResolvedValue({
      success: true,
      data: {
        key: { workspaceId: 'workspace-1', terminalId: 'terminal-1' },
      },
    });
    renameTerminal.mockResolvedValue({ success: true, data: undefined });
    deleteTerminal.mockResolvedValue({ success: true, data: undefined });
    frontendConnect.mockResolvedValue(undefined);
    getAppSettingValueSnapshot.mockReturnValue(undefined);
  });

  it('creates terminal sessions from records without hydrating until the session connects', async () => {
    listTerminals.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'system',
          name: 'Terminal 1',
        },
      ],
    });
    const store = new TerminalManagerStore('project-1', 'task-1');

    store.list.setValue([
      {
        id: 'terminal-1',
        projectId: 'project-1',
        taskId: 'task-1',
        shellId: 'system',
        name: 'Terminal 1',
      },
    ]);

    expect(hydrateTerminal).not.toHaveBeenCalled();

    const session = store.sessions.get('terminal-1');
    expect(session).toBeDefined();

    await session?.connect();

    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(hydrateTerminal).toHaveBeenCalledWith({
      projectId: 'project-1',
      taskId: 'task-1',
      terminalId: 'terminal-1',
    });
    expect(frontendConnect).toHaveBeenCalledTimes(1);

    await session?.connect();

    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(frontendConnect).toHaveBeenCalledTimes(1);

    store.dispose();
  });

  it('uses the cached default shell for optimistic terminals when no shell is specified', async () => {
    getAppSettingValueSnapshot.mockReturnValue({ defaultShell: 'fish' });
    createTerminal.mockResolvedValue({
      success: true,
      data: {
        terminal: {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'fish',
          name: 'Terminal 1',
        },
        key: { workspaceId: 'workspace-1', terminalId: 'terminal-1' },
      },
    });
    const store = new TerminalManagerStore('project-1', 'task-1');

    const promise = store.createTerminal({
      id: 'terminal-1',
      projectId: 'project-1',
      taskId: 'task-1',
      name: 'Terminal 1',
    });

    expect(store.terminals.get('terminal-1')?.data.shellId).toBe('fish');
    await promise;
    store.dispose();
  });

  it('keeps observed terminal records stale and blocks live creation while offline', async () => {
    const host = {
      state: {
        kind: 'degraded',
        situation: 'offline',
        recovery: 'automatic',
      },
      liveAction: {
        kind: 'disabled',
        state: {
          kind: 'degraded',
          situation: 'offline',
          recovery: 'automatic',
        },
      },
    } as ProjectHostAccess;
    const store = new TerminalManagerStore('project-1', 'task-1', host);
    store.list.setValue([]);

    expect(store.observation).toEqual({ kind: 'stale', value: [] });
    await expect(
      store.createTerminal({
        id: 'terminal-offline',
        projectId: 'project-1',
        taskId: 'task-1',
        name: 'Terminal 1',
      })
    ).rejects.toThrow('Live actions are unavailable');
    expect(createTerminal).not.toHaveBeenCalled();
    expect(store.terminals.has('terminal-offline')).toBe(false);
    store.dispose();
  });

  it('keeps a requested session disconnected offline and reconnects it after recovery', async () => {
    listTerminals.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'system',
          name: 'Terminal 1',
        },
      ],
    });
    const state = observable.box<ProjectHostAccessState>({
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    });
    const hostAccess = {
      get state() {
        return state.get();
      },
      get liveAction() {
        const current = state.get();
        return current.kind === 'ready'
          ? ({ kind: 'enabled' } as const)
          : ({ kind: 'disabled', state: current } as const);
      },
    } as ProjectHostAccess;
    const store = new TerminalManagerStore('project-1', 'task-1', hostAccess);
    store.list.setValue([
      {
        id: 'terminal-1',
        projectId: 'project-1',
        taskId: 'task-1',
        shellId: 'system',
        name: 'Terminal 1',
      },
    ]);
    const session = store.sessions.get('terminal-1');

    await session?.connect();

    expect(session?.status).toBe('disconnected');
    expect(hydrateTerminal).not.toHaveBeenCalled();

    runInAction(() => state.set({ kind: 'ready', hostGeneration: 2 }));
    await vi.waitFor(() => expect(session?.status).toBe('ready'));
    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(frontendConnect).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});
