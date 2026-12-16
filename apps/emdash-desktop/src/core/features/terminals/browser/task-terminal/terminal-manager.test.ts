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
const subscribeEvents = vi.hoisted(() => vi.fn(async () => () => {}));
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
    events: { subscribe: subscribeEvents },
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

const sessionControlSupport = vi.hoisted(() => vi.fn());

vi.mock('@core/services/hosts/api/client', () => ({
  getHostsClient: async () => ({ getSessionControlSupport: sessionControlSupport }),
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
    sessionControlSupport.mockResolvedValue('supported');
    listTerminals.mockResolvedValue({ success: true, data: [record] });
    hydrateTerminal.mockResolvedValue({ success: true, data: { key, sessionKey: 'sk' } });
    for (const mock of [takeControl, sendInput, resize])
      mock.mockResolvedValue({ success: true, data: undefined });
  });

  async function open(sessions: Record<string, unknown>) {
    const store = new TerminalManagerStore('p', 'task', undefined, 'ssh-1');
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

  type Control = { role: string; sendInput(data: string): void };
  const controlOf = (store: TerminalManagerStore, id = 't1') =>
    (store as unknown as { controls: Map<string, Control> }).controls.get(id) as Control;
  const mine = { viewerId: 'me', label: 'Windows PC', since: 1 };
  const live = (owner: unknown) => ({
    status: 'live',
    value: { sk: { cols: 80, rows: 24, startedAt: 1, controller: owner } },
  });

  it('forgets who was in control while the host is away', async () => {
    const state = observable.box<ProjectHostAccessState>({ kind: 'ready', hostGeneration: 1 });
    const hostAccess = {
      get state() {
        return state.get();
      },
      liveAction: { kind: 'enabled' },
    } as ProjectHostAccess;
    const store = new TerminalManagerStore('p', 'task', hostAccess, 'ssh-1');
    store.list.setValue([record as never]);
    await store.hydrateTerminal('t1');
    await vi.waitFor(() => expect(observeSessions).toHaveBeenCalledOnce());
    observeSessions.mock.calls[0]?.[1](live(mine));
    await vi.waitFor(() => expect(controlOf(store).role).toBe('controller'));

    runInAction(() =>
      state.set({ kind: 'degraded', situation: 'offline', recovery: 'automatic' } as never)
    );
    expect(controlOf(store).role).toBe('unknown');

    runInAction(() => state.set({ kind: 'ready', hostGeneration: 2 }));
    await vi.waitFor(() => expect(observeSessions).toHaveBeenCalledTimes(2));
    observeSessions.mock.calls[1]?.[1]({ status: 'loading', value: undefined });
    controlOf(store).sendInput('a');
    observeSessions.mock.calls[1]?.[1](live(controller));
    await vi.waitFor(() => expect(takeControl).toHaveBeenCalledOnce());
    expect(controlOf(store).role).not.toBe('unknown');
    store.dispose();
  });

  it('retries a failed session subscription, holding keys until then', async () => {
    vi.useFakeTimers();
    try {
      const store = new TerminalManagerStore('p', 'task', undefined, 'ssh-1');
      store.list.setValue([record as never]);
      await store.hydrateTerminal('t1');
      await vi.advanceTimersByTimeAsync(0);
      observeSessions.mock.calls[0]?.[1]({ status: 'error', error: new Error('lost') });
      expect(controlOf(store).role).toBe('unknown');
      controlOf(store).sendInput('a');
      await vi.advanceTimersByTimeAsync(0);
      expect(sendInput).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(observeSessions).toHaveBeenCalledTimes(2);
      observeSessions.mock.calls[1]?.[1](live(mine));
      await vi.advanceTimersByTimeAsync(0);
      expect(sendInput).toHaveBeenCalledExactlyOnceWith({ ...key, data: 'a' });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes keys through to an older server whose session list keeps failing', async () => {
    sessionControlSupport.mockResolvedValue('unsupported');
    const store = new TerminalManagerStore('p', 'task', undefined, 'ssh-1');
    store.list.setValue([record as never]);
    await store.hydrateTerminal('t1');
    await vi.waitFor(() => expect(observeSessions).toHaveBeenCalledOnce());
    observeSessions.mock.calls[0]?.[1]({ status: 'error', error: new Error('lost') });
    await vi.waitFor(() => expect(controlOf(store).role).toBe('unsupported'));
    expect(sessionControlSupport).toHaveBeenCalledWith({
      host: expect.objectContaining({ id: 'ssh-1' }),
    });
    controlOf(store).sendInput('a');
    await vi.waitFor(() => expect(sendInput).toHaveBeenCalledWith({ ...key, data: 'a' }));
    store.dispose();
  });

  it('holds keys typed right after it restarts an exited shell', async () => {
    const at = (startedAt: number, status: string) => ({
      status: 'live',
      value: { sk: { cols: 80, rows: 24, startedAt, status, controller: mine } },
    });
    const store = await open(at(1, 'running').value);
    const publish = observeSessions.mock.calls[0]?.[1];
    publish(at(1, 'exited'));
    await store.hydrateTerminal('t1');
    controlOf(store).sendInput('a');
    expect(sendInput).not.toHaveBeenCalled();
    publish(at(2, 'running'));
    await vi.waitFor(() =>
      expect(sendInput).toHaveBeenCalledExactlyOnceWith({ ...key, data: 'a' })
    );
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

describe('TerminalManagerStore changes from another computer', () => {
  const record = (id: string, name = id) => ({
    id,
    projectId: 'p',
    taskId: 'task',
    name,
    shellId: 'system' as const,
  });
  const listed = (...data: unknown[]) => listTerminals.mockResolvedValue({ success: true, data });
  const stop = vi.fn();
  type Options = { onEvent(event: object): void; onGap(): void };
  let events: Options;

  beforeEach(() => {
    for (const mock of [createTerminal, listTerminals, deleteTerminal, renameTerminal, stop])
      mock.mockReset();
    frontendDispose.mockReset();
    subscribeEvents.mockImplementation((async (_key: unknown, options: Options) => {
      events = options;
      return stop;
    }) as never);
  });

  async function open() {
    const store = new TerminalManagerStore('p', 'task');
    await vi.waitFor(() => expect(store.isLoaded).toBe(true));
    return store;
  }
  const names = (store: TerminalManagerStore) =>
    [...store.terminals.values()].map(({ data }) => data.name);

  it('shows a created, renamed and removed terminal without any action here', async () => {
    listed(record('t1'), record('t2'));
    const store = await open();

    listed(record('t1', 'build'), record('t3'));
    events.onEvent({ projectId: 'p', taskId: 'task' });

    await vi.waitFor(() => expect(names(store)).toEqual(['build', 't3']));
    expect([...store.sessions.keys()]).toEqual(['t1', 't3']);
    expect(deleteTerminal).not.toHaveBeenCalled();
    store.dispose();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('reloads after missed events, and ignores other tasks', async () => {
    listed();
    const store = await open();
    expect(listTerminals).toHaveBeenCalledOnce();
    events.onEvent({ projectId: 'p', taskId: 'other' });
    expect(listTerminals).toHaveBeenCalledOnce();
    listed(record('t1'));
    events.onGap();
    await vi.waitFor(() => expect(names(store)).toEqual(['t1']));
    store.dispose();
  });

  it('keeps a terminal being created here through a reload that does not list it', async () => {
    listed();
    const store = await open();
    let finish = (_: unknown) => {};
    createTerminal.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const creating = store.createTerminal(record('mine'));
    const session = store.sessions.get('mine');

    events.onEvent({ projectId: 'p', taskId: 'task' });
    await vi.waitFor(() => expect(listTerminals).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.list.loading).toBe(false));
    expect(store.sessions.get('mine')).toBe(session);

    listed(record('mine'), record('theirs'));
    finish({
      success: true,
      data: { terminal: record('mine'), key: { workspaceId: 'w', terminalId: 'mine' } },
    });
    await creating;
    await vi.waitFor(() => expect(names(store)).toEqual(['mine', 'theirs']));
    expect(store.sessions.get('mine')).toBe(session);
    store.dispose();
  });

  it('does not bring back a terminal deleted here while the list was being read', async () => {
    listed(record('t1'));
    const store = await open();
    let answer = (_: unknown) => {};
    listTerminals.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    events.onEvent({ projectId: 'p', taskId: 'task' });
    await vi.waitFor(() => expect(listTerminals).toHaveBeenCalledTimes(2));
    deleteTerminal.mockResolvedValue({ success: true, data: undefined });
    await store.deleteTerminal('t1');

    listed();
    answer({ success: true, data: [record('t1')] });
    await vi.waitFor(() => expect(store.list.loading).toBe(false));
    expect(names(store)).toEqual([]);
    store.dispose();
  });
});
