import { formatHostRef, hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ConversationsClientModule from '@core/features/conversations/api/browser/client';
import { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';

const localSessionHost = () => formatHostRef(LOCAL_HOST_REF);

const hydrateConversation = vi.hoisted(() => vi.fn());
const dehydrateConversation = vi.hoisted(() => vi.fn());
const frontendConnect = vi.hoisted(() => vi.fn());
const frontendDispose = vi.hoisted(() => vi.fn());
const tuiResize = vi.hoisted(() => vi.fn());
const conversationsClientOverride = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('@core/features/conversations/api/browser/client', async (importOriginal) => {
  const actual = await importOriginal<typeof ConversationsClientModule>();
  return {
    ...actual,
    getConversationsClient: () =>
      conversationsClientOverride.current
        ? Promise.resolve(conversationsClientOverride.current)
        : actual.getConversationsClient(),
  };
});

vi.mock('@core/features/terminals/api/browser/pty/session-viewer', () => ({
  getSessionViewer: async () => ({ viewerId: 'me', label: 'Windows PC' }),
}));

vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({
    onOpenExternal: vi.fn(),
    onOpenFile: vi.fn(),
  }),
}));

vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    constructor(readonly sessionId: string) {}

    connect = frontendConnect;
    dispose = frontendDispose;
  },
}));

describe('ConversationManagerStore session hydration', () => {
  beforeEach(() => {
    hydrateConversation.mockReset();
    dehydrateConversation.mockReset();
    frontendConnect.mockReset();
    frontendDispose.mockReset();
    tuiResize.mockReset();
    conversationsClientOverride.current = null;

    hydrateConversation.mockResolvedValue(undefined);
    dehydrateConversation.mockResolvedValue(undefined);
    frontendConnect.mockResolvedValue(undefined);
  });

  it('does not hydrate conversations from the PTY session connect path', async () => {
    const store = new ConversationManagerStore(
      'project-1',
      'task-1',
      [
        {
          id: 'conversation-1',
          projectId: 'project-1',
          taskId: 'task-1',
          providerId: 'codex',
          title: 'Conversation 1',
          lastInteractedAt: null,
          isInitialConversation: false,
        },
      ],
      localSessionHost
    );

    const session = store.sessions.get('conversation-1');
    expect(session).toBeDefined();

    await session?.connect();

    expect(hydrateConversation).not.toHaveBeenCalled();
    expect(frontendConnect).toHaveBeenCalledTimes(1);

    store.dispose();
  });

  it('marks only starting and running TUI sessions active', () => {
    const store = new ConversationManagerStore('project-1', 'task-1', [], localSessionHost);

    (
      store as unknown as {
        handleTuiSessionListChanged(list: Record<string, unknown>): void;
      }
    ).handleTuiSessionListChanged({
      starting: {
        conversationId: 'starting',
        providerId: 'codex',
        sessionId: null,
        status: 'starting',
        cols: 80,
        rows: 24,
        resume: null,
        startedAt: 1,
      },
      running: {
        conversationId: 'running',
        providerId: 'codex',
        sessionId: null,
        status: 'running',
        cols: 80,
        rows: 24,
        resume: null,
        startedAt: 1,
      },
      exited: {
        conversationId: 'exited',
        providerId: 'codex',
        sessionId: null,
        status: 'exited',
        cols: 80,
        rows: 24,
        resume: null,
        startedAt: 1,
      },
    });

    expect(store.activeTuiSessionIds.has('starting')).toBe(true);
    expect(store.activeTuiSessionIds.has('running')).toBe(true);
    expect(store.activeTuiSessionIds.has('exited')).toBe(false);

    store.dispose();
  });

  it('re-sends a pane resize the runtime dropped before the PTY spawned', async () => {
    const store = new ConversationManagerStore(
      'project-1',
      'task-1',
      [
        {
          id: 'conversation-1',
          projectId: 'project-1',
          taskId: 'task-1',
          providerId: 'claude',
          title: 'Claude (1)',
          lastInteractedAt: null,
          isInitialConversation: true,
        },
      ],
      localSessionHost
    );
    conversationsClientOverride.current = { tui: { resize: tuiResize } };
    const connector = (
      store.sessions.get('conversation-1') as unknown as {
        connector: { resize(cols: number, rows: number): void };
      }
    ).connector;
    const listChanged = (cols: number, rows: number, startedAt = 1) =>
      (
        store as unknown as {
          handleTuiSessionListChanged(list: Record<string, unknown>): void;
        }
      ).handleTuiSessionListChanged({
        'conversation-1': {
          conversationId: 'conversation-1',
          providerId: 'claude',
          sessionId: null,
          status: 'running',
          cols,
          rows,
          resume: null,
          startedAt,
        },
      });

    // The terminal mounts and sizes itself while the worktree is still provisioning.
    connector.resize(190, 48);
    await vi.waitFor(() => expect(tuiResize).toHaveBeenCalledTimes(1));

    // The PTY then spawns at a different size; the dropped resize is replayed once.
    listChanged(190, 51);
    await vi.waitFor(() => expect(tuiResize).toHaveBeenCalledTimes(2));
    expect(tuiResize).toHaveBeenLastCalledWith({
      conversationId: 'conversation-1',
      cols: 190,
      rows: 48,
    });
    listChanged(190, 51);
    listChanged(190, 48);
    await Promise.resolve();
    expect(tuiResize).toHaveBeenCalledTimes(2);

    store.dispose();
  });

  it('does not re-send sizes or input as a viewer until the user types', async () => {
    const takeControl = vi.fn(async () => ({ success: true, data: undefined }));
    const sendInput = vi.fn(async () => ({ success: true, data: undefined }));
    const store = new ConversationManagerStore(
      'project-1',
      'task-1',
      [
        {
          id: 'conversation-1',
          projectId: 'project-1',
          taskId: 'task-1',
          providerId: 'claude',
          title: 'Claude (1)',
          lastInteractedAt: null,
          isInitialConversation: true,
        },
      ],
      () => formatHostRef(hostRef('remote', 'connection-1'))
    );
    conversationsClientOverride.current = { tui: { resize: tuiResize, takeControl, sendInput } };
    const { connector } = store.sessions.get('conversation-1') as unknown as {
      connector: {
        resize(cols: number, rows: number): void;
        sendInput(data: string, origin?: string): void;
        control: { role: string; setVisible(visible: boolean): void };
      };
    };
    (
      store as unknown as { handleTuiSessionListChanged(list: Record<string, unknown>): void }
    ).handleTuiSessionListChanged({
      'conversation-1': {
        status: 'running',
        cols: 200,
        rows: 60,
        startedAt: 1,
        controller: { viewerId: 'other', label: 'MacBook Pro', since: 1 },
      },
    });
    await vi.waitFor(() => expect(connector.control.role).toBe('viewer'));
    connector.control.setVisible(true);
    connector.resize(190, 48);
    connector.sendInput('reply', 'reply');
    await new Promise((resolve) => setTimeout(resolve));
    expect(tuiResize).not.toHaveBeenCalled();
    expect(sendInput).not.toHaveBeenCalled();

    connector.sendInput('a');
    await vi.waitFor(() =>
      expect(sendInput).toHaveBeenCalledWith({ conversationId: 'conversation-1', data: 'a' })
    );
    expect(takeControl).toHaveBeenCalledExactlyOnceWith({
      conversationId: 'conversation-1',
      cols: 190,
      rows: 48,
      viewer: { viewerId: 'me', label: 'Windows PC' },
    });
    store.dispose();
  });

  it('holds typing across a reconnect and applies the list to a conversation added later', async () => {
    const takeControl = vi.fn(async () => ({ success: true, data: undefined }));
    const sendInput = vi.fn(async () => ({ success: true, data: undefined }));
    conversationsClientOverride.current = { tui: { resize: tuiResize, takeControl, sendInput } };
    const store = new ConversationManagerStore('project-1', 'task-1', [], () =>
      formatHostRef(hostRef('remote', 'connection-1'))
    );
    const internals = store as unknown as {
      handleTuiSessionListChanged(list: Record<string, unknown> | undefined): void;
      addConversation(conversation: unknown): void;
    };
    const list = (viewerId: string, since: number) => ({
      'conversation-1': {
        status: 'running',
        cols: 80,
        rows: 24,
        startedAt: 1,
        controller: { viewerId, label: viewerId, since },
      },
    });
    internals.handleTuiSessionListChanged(list('me', 1));
    runInAction(() =>
      internals.addConversation({
        id: 'conversation-1',
        projectId: 'project-1',
        taskId: 'task-1',
        providerId: 'claude',
        title: 'Claude (1)',
      })
    );
    const { connector } = store.sessions.get('conversation-1') as unknown as {
      connector: { sendInput(data: string): void; control: { role: string; disconnected(): void } };
    };
    await vi.waitFor(() => expect(connector.control.role).toBe('controller'));

    connector.control.disconnected();
    internals.handleTuiSessionListChanged(undefined); // what the rebuilt observer reports first
    connector.sendInput('a');
    await new Promise((resolve) => setTimeout(resolve));
    expect(sendInput).not.toHaveBeenCalled();

    internals.handleTuiSessionListChanged(list('other', 2));
    await vi.waitFor(() => expect(sendInput).toHaveBeenCalledOnce());
    expect(takeControl).toHaveBeenCalledOnce();
    expect(takeControl.mock.invocationCallOrder[0]).toBeLessThan(
      sendInput.mock.invocationCallOrder[0] ?? 0
    );
    store.dispose();
  });

  it('holds keys typed right after it restarts an exited agent', async () => {
    const sendInput = vi.fn(async () => ({ success: true, data: undefined }));
    const hydrate = vi.fn(async () => ({ success: true, data: undefined }));
    conversationsClientOverride.current = {
      tui: { resize: tuiResize, sendInput },
      hydrateConversation: hydrate,
    };
    const conversation = {
      id: 'conversation-1',
      projectId: 'project-1',
      taskId: 'task-1',
      providerId: 'claude',
      title: 'Claude (1)',
    };
    const store = new ConversationManagerStore('project-1', 'task-1', [conversation as never], () =>
      formatHostRef(hostRef('remote', 'connection-1'))
    );
    const { connector } = store.sessions.get('conversation-1') as unknown as {
      connector: { sendInput(data: string): void };
    };
    const publish = (startedAt: number, status: string) =>
      (
        store as unknown as { handleTuiSessionListChanged(list: unknown): void }
      ).handleTuiSessionListChanged({
        'conversation-1': {
          status,
          cols: 80,
          rows: 24,
          startedAt,
          controller: { viewerId: 'me', label: 'me', since: 1 },
        },
      });
    publish(1, 'running');
    publish(1, 'exited');
    await store.hydrateConversation('conversation-1');
    expect(hydrate).toHaveBeenCalledOnce();
    connector.sendInput('a');
    publish(2, 'running');
    await vi.waitFor(() =>
      expect(sendInput).toHaveBeenCalledExactlyOnceWith({
        conversationId: 'conversation-1',
        data: 'a',
      })
    );
    store.dispose();
  });

  it('marks closed ACP sessions inactive', () => {
    const store = new ConversationManagerStore('project-1', 'task-1', [], localSessionHost);

    (
      store as unknown as {
        handleAcpSessionListChanged(list: Record<string, unknown>): void;
      }
    ).handleAcpSessionListChanged({
      ready: acpSession('ready', 'ready'),
      closed: acpSession('closed', 'closed'),
    });

    expect(store.activeAcpSessionIds.has('ready')).toBe(true);
    expect(store.activeAcpSessionIds.has('closed')).toBe(false);

    store.dispose();
  });

  it('retains prior runtime observations as stale while offline', () => {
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
    const store = new ConversationManagerStore('project-1', 'task-1', [], localSessionHost, host);

    expect(store.runtimeObservation).toEqual({ kind: 'unavailable' });
    (
      store as unknown as {
        handleAcpSessionListChanged(list: Record<string, unknown>): void;
      }
    ).handleAcpSessionListChanged({ ready: acpSession('ready', 'ready') });

    expect(store.runtimeObservation).toEqual({
      kind: 'stale',
      value: {
        activeAcpSessionIds: ['ready'],
        activeTuiSessionIds: [],
      },
    });
    store.dispose();
  });

  it('preserves transcripts and resumes requested sessions after recovery', async () => {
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
    const transcript = {
      id: 'conversation-1',
      projectId: 'project-1',
      taskId: 'task-1',
      providerId: 'codex',
      title: 'Preserved transcript',
      lastInteractedAt: null,
      isInitialConversation: false,
    };
    const store = new ConversationManagerStore(
      'project-1',
      'task-1',
      [transcript],
      localSessionHost,
      hostAccess
    );
    const session = store.sessions.get(transcript.id);

    await session?.connect();

    expect(session?.status).toBe('disconnected');
    expect(store.conversations.get(transcript.id)?.data.title).toBe('Preserved transcript');
    expect(frontendConnect).not.toHaveBeenCalled();

    runInAction(() => state.set({ kind: 'ready', hostGeneration: 2 }));
    await vi.waitFor(() => expect(session?.status).toBe('ready'));
    expect(frontendConnect).toHaveBeenCalledTimes(1);
    expect(store.conversations.get(transcript.id)?.data.title).toBe('Preserved transcript');
    store.dispose();
  });
});

describe('ConversationManagerStore changes from another computer', () => {
  type Options = { onEvent(event: object): void; onGap(): void };
  const conversation = (id: string, title = id, taskId = 'task-1') => ({
    id,
    projectId: 'project-1',
    taskId,
    providerId: 'codex' as const,
    title,
    lastInteractedAt: null,
    isInitialConversation: false,
  });
  // The session listeners need a ready host, which these tests do not.
  const offline = { kind: 'degraded', situation: 'offline', recovery: 'automatic' } as const;
  const host = {
    state: offline,
    liveAction: { kind: 'disabled', state: offline },
  } as ProjectHostAccess;
  const listeners: Options[] = [];
  const getConversationsForTask = vi.fn();
  const deleteConversation = vi.fn();
  const emit = (event: object) => listeners.forEach(({ onEvent }) => onEvent(event));

  beforeEach(() => {
    vi.stubGlobal('window', {});
    listeners.length = 0;
    getConversationsForTask.mockReset();
    conversationsClientOverride.current = {
      events: {
        subscribe: async (_: unknown, options: Options) => {
          listeners.push(options);
          return () => {};
        },
      },
      getConversationsForTask,
      deleteConversation,
      dehydrateConversation,
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    conversationsClientOverride.current = null;
  });

  async function open(...preloaded: ReturnType<typeof conversation>[]) {
    const store = new ConversationManagerStore(
      'project-1',
      'task-1',
      preloaded,
      localSessionHost,
      host
    );
    await vi.waitFor(() => expect(listeners).toHaveLength(4));
    return store;
  }

  it('drops a removed conversation from view without asking the host for anything', async () => {
    const store = await open(conversation('a'), conversation('b'));
    const destroy = vi.spyOn(store.sessions.get('a')!, 'destroy');

    emit({ type: 'removed', conversationId: 'a' });

    expect([...store.conversations.keys()]).toEqual(['b']);
    expect([...store.sessions.keys()]).toEqual(['b']);
    expect(destroy).toHaveBeenCalledOnce();
    expect(deleteConversation).not.toHaveBeenCalled();
    expect(dehydrateConversation).not.toHaveBeenCalled();
    store.dispose();
  });

  it('drops a conversation that moved to another task', async () => {
    const store = await open(conversation('a'));
    emit({ type: 'created', conversation: conversation('a', 'a', 'task-2') });
    expect(store.conversations.size).toBe(0);
    store.dispose();
  });

  it('reads the conversations again after missed events', async () => {
    const store = await open(conversation('gone'), conversation('kept'));
    getConversationsForTask.mockResolvedValue([
      conversation('kept', 'Renamed'),
      conversation('new'),
    ]);
    listeners.forEach(({ onGap }) => onGap());
    await vi.waitFor(() => expect([...store.conversations.keys()]).toEqual(['kept', 'new']));
    expect(store.conversations.get('kept')?.data.title).toBe('Renamed');
    expect(getConversationsForTask).toHaveBeenCalledOnce();
    store.dispose();
  });
});

function acpSession(conversationId: string, lifecycle: 'ready' | 'closed') {
  return {
    conversationId,
    projectId: 'project-1',
    taskId: 'task-1',
    providerId: 'codex',
    lifecycle,
    isGenerating: false,
    lastStopReason: null,
    lastTurnErrored: false,
    pendingPermissionCount: 0,
    backgroundAgentCount: 0,
    queuedPromptCount: 0,
    title: null,
    updatedAt: 1,
  };
}
