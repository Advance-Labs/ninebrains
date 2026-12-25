import {
  isLocalHostRef,
  parseHostRef,
  type SerializedHostRef,
} from '@emdash/core/primitives/host/api';
import type { SessionSummary } from '@emdash/core/runtimes/acp/api/client';
import type { TuiSessionList, TuiUsageLimit } from '@emdash/core/runtimes/tui-agents/api';
import { createScope, type Disposable } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import { observe, remote } from '@emdash/wire/state';
import type { Terminal } from '@xterm/xterm';
import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { conversationsContract } from '@core/features/conversations/api';
// TODO(conversations-extraction): Inject file-link handlers instead of importing task editor plumbing.
import { makeFileLinkHandlers } from '@core/features/editor/api/browser/open-file-in-file-editor';
import {
  classifyLiveRuntimeObservation,
  type LiveRuntimeObservation,
} from '@core/features/projects/api/browser/live-runtime-observation';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
import {
  SessionControl,
  type PublishedSession,
  type SessionControlTransport,
} from '@core/features/terminals/api/browser/pty/session-control';
import { hostSupportsSessionControl } from '@core/features/terminals/api/browser/pty/session-control-support';
import { SessionListWatch } from '@core/features/terminals/api/browser/pty/session-list-watch';
import { getSessionViewer } from '@core/features/terminals/api/browser/pty/session-viewer';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { type AgentStatus, type NotificationType } from '@core/primitives/agents/api';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import {
  type Conversation,
  type ConversationEvent,
  type CreateConversationParams,
} from '@core/primitives/conversations/api';
import { log } from '@core/primitives/logging/browser/logger';
import { makePtySessionId } from '@core/primitives/pty/api';
import { getConversationsClient } from './client';

/**
 * Supplies measured terminal dimensions for a conversation's PTY spawn.
 * Injected by the workbench composition (which owns the pane layout); may wait
 * briefly for the pane's first measurement. Resolves null when no measurement
 * is available in time, in which case the spawn falls back to the backend
 * default size.
 */
export type ConversationInitialSizeResolver = (
  conversationId?: string
) => Promise<{ cols: number; rows: number } | null>;

export class ConversationManagerStore implements Disposable {
  private _initialSizeResolver: ConversationInitialSizeResolver | null = null;
  private readonly tuiConnectors = new Map<string, TuiAgentsConnector>();
  /** The latest live list, for conversations added after it arrived. Null when not current. */
  private tuiSessions: TuiSessionList | null = null;
  private tuiSessionsWatch: SessionListWatch | null = null;
  private offAgentStatusChanged: (() => void) | null = null;
  private offTuiSessionState: (() => void) | null = null;
  private offAcpSessionState: (() => void) | null = null;
  private offConversationCreated: (() => void) | null = null;
  private offConversationChanges: (() => void) | null = null;
  private offConversationRemoved: (() => void) | null = null;
  private resyncing: Promise<void> | null = null;
  private readonly _disposeReaction: () => void;
  private readonly _disposeHostReaction: () => void;
  private _hasObservedTuiSessions = false;
  private _hasObservedAcpSessions = false;

  /** Data layer: plain Conversation records loaded from the main process. */
  readonly list: Resource<Conversation[]>;
  /** Runtime state stores keyed by conversation id — populated by reaction on list.data. */
  conversations = observable.map<string, ConversationStore>();
  /** Session layer keyed by conversation id — created alongside data, connected lazily. */
  sessions = observable.map<string, PtySession>();
  activeTuiSessionIds = observable.set<string>();
  /** Provider usage-limit notices seen in live TUI sessions, keyed by conversation id. */
  usageLimits = observable.map<string, TuiUsageLimit>();
  activeAcpSessionIds = observable.set<string>();

  constructor(
    private readonly projectId: string,
    private readonly taskId: string,
    preloaded: Conversation[] | undefined,
    private readonly sessionHost: () => SerializedHostRef,
    readonly hostAccess?: ProjectHostAccess
  ) {
    makeObservable<ConversationManagerStore, '_hasObservedAcpSessions' | '_hasObservedTuiSessions'>(
      this,
      {
        conversations: observable,
        sessions: observable,
        activeTuiSessionIds: observable,
        usageLimits: observable,
        activeAcpSessionIds: observable,
        _hasObservedTuiSessions: observable,
        _hasObservedAcpSessions: observable,
        activeSessionIds: computed,
        taskStatus: computed,
        runtimeObservation: computed,
      }
    );

    const hasPreloaded = preloaded !== undefined;
    this.list = new Resource<Conversation[]>(
      hasPreloaded
        ? null
        : async () =>
            (await getConversationsClient()).getConversationsForTask({
              projectId,
              taskId,
            }),
      hasPreloaded ? [] : [{ kind: 'demand' }],
      hasPreloaded ? { init: preloaded } : undefined
    );

    // When preloaded data is available, populate the maps synchronously so
    // they are accessible immediately — even when this constructor is called
    // from within a MobX action, where reaction callbacks (including
    // fireImmediately) are deferred until the outermost action completes.
    if (preloaded) {
      runInAction(() => {
        for (const conversation of preloaded) {
          if (!this.conversations.has(conversation.id)) {
            this.conversations.set(conversation.id, new ConversationStore(conversation));
          }
          if (!this.sessions.has(conversation.id)) {
            this.sessions.set(conversation.id, this.createSession(conversation));
          }
        }
      });
    }

    // Sync conversations and sessions maps whenever resource data changes.
    // fireImmediately handles the non-preloaded case; for preloaded data the
    // maps are already populated above so this is a no-op on first run.
    this._disposeReaction = reaction(
      () => this.list.data,
      (data) => {
        if (!data) return;
        runInAction(() => {
          for (const conversation of data) {
            if (!this.conversations.has(conversation.id)) {
              this.conversations.set(conversation.id, new ConversationStore(conversation));
            }
            if (!this.sessions.has(conversation.id)) {
              this.sessions.set(conversation.id, this.createSession(conversation));
            }
          }
        });
      },
      { fireImmediately: true }
    );
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        if (state?.kind !== 'ready') return;
        for (const session of this.sessions.values()) session.resumeIfRequested();
      }
    );

    this.offAgentStatusChanged = this.listenToAgentStatusChanged();
    this.offTuiSessionState = this.listenToTuiSessionState();
    this.offAcpSessionState = this.listenToAcpSessionState();
    this.offConversationCreated = this.listenToConversationCreated();
    this.offConversationChanges = this.listenToConversationChanges();
    this.offConversationRemoved = this.listenToConversationRemoved();
    if (!hasPreloaded) void this.list.load();
  }

  private addConversation(conversation: Conversation): void {
    if (!this.conversations.has(conversation.id)) {
      this.conversations.set(conversation.id, new ConversationStore(conversation));
    }
    if (!this.sessions.has(conversation.id)) {
      this.sessions.set(conversation.id, this.createSession(conversation));
    }
  }

  /** Only this window forgets it. Other computers may still be using its session on the host. */
  private removeFromView(conversationId: string): void {
    this.sessions.get(conversationId)?.destroy();
    this.sessions.delete(conversationId);
    this.conversations.delete(conversationId);
    this.tuiConnectors.delete(conversationId);
  }

  /** Reads what events missed by this window changed. */
  private resync(): Promise<void> {
    this.resyncing ??= this.reloadConversations()
      .catch((error) => log.warn('ConversationManagerStore: resync failed', { error }))
      .finally(() => {
        this.resyncing = null;
      });
    return this.resyncing;
  }

  private async reloadConversations(): Promise<void> {
    // One created while the read is in flight is missing from it, but not gone.
    const known = [...this.conversations.keys()];
    const client = await getConversationsClient();
    const current = await client.getConversationsForTask({
      projectId: this.projectId,
      taskId: this.taskId,
    });
    const ids = new Set(current.map((conversation) => conversation.id));
    runInAction(() => {
      for (const conversation of current) {
        const store = this.conversations.get(conversation.id);
        if (store) Object.assign(store.data, conversation);
        else this.addConversation(conversation);
      }
      for (const id of known) if (!ids.has(id)) this.removeFromView(id);
    });
  }

  private subscribeConversationEvents(onEvent: (event: ConversationEvent) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getConversationsClient().then(async (client) => {
      const nextUnsubscribe = await client.events.subscribe(undefined, {
        onEvent,
        onGap: () => void this.resync(),
      });
      if (disposed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }

  private listenToAgentStatusChanged(): () => void {
    return this.subscribeConversationEvents((payload) => {
      if (payload.type !== 'agent-status-changed') return;
      if (payload.taskId !== this.taskId) return;
      const conversationStore = this.conversations.get(payload.conversationId);
      if (!conversationStore) return;

      runInAction(() => {
        conversationStore.status = payload.status;
        conversationStore.seen = payload.seen;
        // Ninebrains: keep the prompt type for Mission Control's grouping.
        conversationStore.lastNotificationType =
          payload.status === 'awaiting-input' ? (payload.notificationType ?? null) : null;
      });
    });
  }

  private listenToTuiSessionState(): () => void {
    if (typeof window === 'undefined') return () => {};
    const disposeReaction = reaction(
      () => ({ host: this.sessionHost(), accessKind: this.hostAccess?.state.kind }),
      ({ host, accessKind }) => {
        this.tuiSessionsWatch?.stop();
        this.tuiSessionsWatch = null;
        if (accessKind !== undefined && accessKind !== 'ready') return;
        this.tuiSessionsWatch = this.createTuiSessionsWatch(host);
        this.tuiSessionsWatch.start();
      },
      { fireImmediately: true }
    );
    return () => {
      disposeReaction();
      this.tuiSessionsWatch?.stop();
      this.tuiSessionsWatch = null;
    };
  }

  private createTuiSessionsWatch(host: SerializedHostRef): SessionListWatch {
    const watch = new SessionListWatch({
      label: `conversation-manager:tui-sessions:${host}`,
      controls: () => this.tuiControls(),
      supportsControl: () => hostSupportsSessionControl(parseHostRef(host)),
      subscribe: async (scope, failed) => {
        const client = await getConversationsClient();
        if (scope.disposed) return;
        const sessions = remote(conversationsContract.tui.sessions, client.tui.sessions, {
          scope,
          lingerMs: 15_000,
        });
        observe(
          sessions({ host, projectId: this.projectId }).states.list,
          (snapshot) => {
            if (snapshot.status === 'error') {
              failed(snapshot.error);
              return;
            }
            if (snapshot.value) watch.succeeded();
            this.handleTuiSessionListChanged(snapshot.value);
          },
          { scope }
        );
      },
      onLost: () => {
        this.tuiSessions = null;
      },
      onFailed: (error) => {
        log.warn('ConversationManagerStore: live sessions unavailable, retrying', { error });
        // A local host has nothing to lose track of; a failed list has always read as empty.
        if (!this.isRemote()) this.handleTuiSessionListChanged({});
      },
    });
    return watch;
  }

  private *tuiControls(): Iterable<SessionControl> {
    for (const { control } of this.tuiConnectors.values()) yield control;
  }

  /** Undefined while the list has not arrived, which says nothing about what is running. */
  private handleTuiSessionListChanged(list: TuiSessionList | undefined): void {
    if (!list) return;
    this.tuiSessions = list;
    runInAction(() => {
      this._hasObservedTuiSessions = true;
      this.activeTuiSessionIds.clear();
      for (const [conversationId, session] of Object.entries(list)) {
        if (session.status === 'starting' || session.status === 'running') {
          this.activeTuiSessionIds.add(conversationId);
        }
        // Compare by detection time so a replayed snapshot doesn't churn observers.
        const usageLimit = session.usageLimit;
        if (!usageLimit) {
          this.usageLimits.delete(conversationId);
        } else if (this.usageLimits.get(conversationId)?.detectedAt !== usageLimit.detectedAt) {
          this.usageLimits.set(conversationId, usageLimit);
        }
      }
      for (const [conversationId, connector] of this.tuiConnectors) {
        connector.sessionChanged(list[conversationId]);
      }
      for (const conversationId of [...this.usageLimits.keys()]) {
        if (!(conversationId in list)) this.usageLimits.delete(conversationId);
      }
    });
  }

  private listenToAcpSessionState(): () => void {
    if (typeof window === 'undefined') return () => {};
    let currentScope: ReturnType<typeof createScope> | undefined;
    const disposeReaction = reaction(
      () => ({ host: this.sessionHost(), accessKind: this.hostAccess?.state.kind }),
      ({ host, accessKind }) => {
        void currentScope?.dispose();
        currentScope = undefined;
        if (accessKind !== undefined && accessKind !== 'ready') return;
        currentScope = createScope({ label: `conversation-manager:acp-sessions:${host}` });
        const scope = currentScope;
        void (async () => {
          const client = await getConversationsClient();
          if (scope.disposed) return;
          const sessions = remote(conversationsContract.acp.sessions, client.acp.sessions, {
            scope,
            lingerMs: 15_000,
          });
          const member = sessions({ host, projectId: this.projectId });
          observe(
            member.states.list,
            (snapshot) => this.handleAcpSessionListChanged(snapshot.value ?? {}),
            { scope }
          );
        })();
      },
      { fireImmediately: true }
    );
    return () => {
      disposeReaction();
      void currentScope?.dispose();
    };
  }

  private handleAcpSessionListChanged(list: Record<string, SessionSummary>): void {
    runInAction(() => {
      this._hasObservedAcpSessions = true;
      this.activeAcpSessionIds.clear();
      for (const [conversationId, session] of Object.entries(list)) {
        if (session.lifecycle !== 'closed') {
          this.activeAcpSessionIds.add(conversationId);
        }
      }
    });
  }

  private listenToConversationCreated(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'created') return;
      const { conversation } = event;
      const isOurs =
        conversation.taskId === this.taskId && conversation.projectId === this.projectId;
      runInAction(() => {
        if (!isOurs) {
          // Moved to another task.
          if (this.conversations.has(conversation.id)) this.removeFromView(conversation.id);
          return;
        }
        this.addConversation(conversation);
      });
    });
  }

  private listenToConversationChanges(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'changed') return;
      if (event.taskId !== this.taskId) return;
      const store = this.conversations.get(event.conversationId);
      if (!store) return;
      runInAction(() => {
        Object.assign(store.data, event.changes);
      });
    });
  }

  private listenToConversationRemoved(): () => void {
    return this.subscribeConversationEvents((event) => {
      if (event.type !== 'removed' || !this.conversations.has(event.conversationId)) return;
      runInAction(() => this.removeFromView(event.conversationId));
    });
  }

  get taskStatus(): AgentStatus | null {
    let hasWorking = false;
    let hasUnseenError = false;
    let hasUnseenCompleted = false;
    for (const conversation of this.conversations.values()) {
      if (!conversation.seen && conversation.status === 'awaiting-input') return 'awaiting-input';
      if (conversation.status === 'working') hasWorking = true;
      if (!conversation.seen && conversation.status === 'error') hasUnseenError = true;
      if (!conversation.seen && conversation.status === 'completed') hasUnseenCompleted = true;
    }
    if (hasWorking) return 'working';
    if (hasUnseenError) return 'error';
    if (hasUnseenCompleted) return 'completed';
    return null;
  }

  get activeSessionIds(): Set<string> {
    return new Set([...this.activeTuiSessionIds, ...this.activeAcpSessionIds]);
  }

  get runtimeObservation(): LiveRuntimeObservation<{
    activeTuiSessionIds: string[];
    activeAcpSessionIds: string[];
  }> {
    const observed =
      this._hasObservedTuiSessions || this._hasObservedAcpSessions
        ? {
            activeTuiSessionIds: [...this.activeTuiSessionIds],
            activeAcpSessionIds: [...this.activeAcpSessionIds],
          }
        : undefined;
    return classifyLiveRuntimeObservation(
      this.hostAccess?.state ?? { kind: 'ready', hostGeneration: 0 },
      observed
    );
  }

  isSessionActive(conversationId: string): boolean {
    return (
      this.activeTuiSessionIds.has(conversationId) || this.activeAcpSessionIds.has(conversationId)
    );
  }

  /**
   * Injected by the owning composition so PTY spawns can start at the pane's
   * measured size instead of the backend default. Pass null to detach.
   */
  setInitialSizeResolver(resolver: ConversationInitialSizeResolver | null): void {
    this._initialSizeResolver = resolver;
  }

  private async resolveInitialSize(
    conversationId?: string
  ): Promise<{ cols: number; rows: number } | undefined> {
    const resolver = this._initialSizeResolver;
    if (!resolver) return undefined;
    try {
      return (await resolver(conversationId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async createConversation(params: CreateConversationParams): Promise<Conversation> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    // ACP conversations start lazily and have no PTY, so skip the size wait.
    const initialSize =
      params.type === 'acp'
        ? params.initialSize
        : (params.initialSize ?? (await this.resolveInitialSize()));
    const viewer = params.type === 'acp' ? undefined : await this.remoteViewer();
    const result = await (
      await getConversationsClient()
    ).createConversation({ ...params, initialSize, ...(viewer && { viewer }) });
    if (!result.success) throw new Error(result.error.type);
    const conversation = result.data;
    runInAction(() => {
      this.addConversation(conversation);
    });
    return conversation;
  }

  async hydrateConversation(conversationId: string): Promise<void> {
    const hydrated = this.hydrate(conversationId);
    // It restarts an agent that exited.
    this.tuiConnectors.get(conversationId)?.control.expectStart(hydrated);
    return hydrated;
  }

  private async hydrate(conversationId: string): Promise<void> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    // Hydrate is a no-op spawn-wise for ACP conversations; only PTY-backed
    // conversations benefit from waiting on a pane measurement.
    const isPty = this.conversations.get(conversationId)?.data.type !== 'acp';
    const initialSize = isPty ? await this.resolveInitialSize(conversationId) : undefined;
    // Every open tab hydrates; only the one on screen may become this computer's.
    const viewer = this.tuiConnectors.get(conversationId)?.control.visibleViewer;
    const result = await (
      await getConversationsClient()
    ).hydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
      initialSize,
      ...(viewer && { viewer }),
    });
    if (!result.success) throw new Error(result.error.type);
  }

  async dehydrateConversation(conversationId: string): Promise<void> {
    const session = this.sessions.get(conversationId);
    session?.dispose();
    if (this.hostAccess?.liveAction.kind === 'disabled') return;
    const result = await (
      await getConversationsClient()
    ).dehydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
    });
    if (!result.success) throw new Error(conversationErrorMessage(result.error));
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    const session = this.sessions.get(conversationId);
    if (!store) return;

    runInAction(() => {
      this.conversations.delete(conversationId);
      this.sessions.delete(conversationId);
    });

    try {
      await (
        await getConversationsClient()
      ).deleteConversation({
        projectId: this.projectId,
        taskId: this.taskId,
        conversationId,
      });
      session?.destroy();
      this.tuiConnectors.delete(conversationId);
    } catch (err) {
      runInAction(() => {
        this.conversations.set(conversationId, store);
        if (session) this.sessions.set(conversationId, session);
      });
      throw err;
    }
  }

  async killSession(conversationId: string): Promise<void> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const client = await getConversationsClient();
    const result =
      conversation.data.type === 'acp'
        ? await client.acp.terminate({ conversationId })
        : await client.tui.kill({ conversationId });
    if (!result.success) {
      throw new Error(
        conversationErrorMessage(result.error, `Failed to kill session '${conversationId}'`)
      );
    }
    runInAction(() => {
      this.activeAcpSessionIds.delete(conversationId);
      this.activeTuiSessionIds.delete(conversationId);
    });
  }

  async renameConversation(conversationId: string, name: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    if (!store) return;

    const previousTitle = store.data.title;

    runInAction(() => {
      store.data.title = name;
    });

    try {
      await (
        await getConversationsClient()
      ).renameConversation({
        conversationId,
        name,
      });
    } catch (err) {
      runInAction(() => {
        store.data.title = previousTitle;
      });
      throw err;
    }
  }

  dispose(): void {
    this._disposeReaction();
    this._disposeHostReaction();
    this.offAgentStatusChanged?.();
    this.offAgentStatusChanged = null;
    this.offTuiSessionState?.();
    this.offTuiSessionState = null;
    this.offAcpSessionState?.();
    this.offAcpSessionState = null;
    this.offConversationCreated?.();
    this.offConversationCreated = null;
    this.offConversationChanges?.();
    this.offConversationChanges = null;
    this.offConversationRemoved?.();
    this.offConversationRemoved = null;
    for (const session of this.sessions.values()) {
      session.destroy();
    }
  }

  private isRemote(): boolean {
    return !isLocalHostRef(parseHostRef(this.sessionHost()));
  }

  private async remoteViewer() {
    if (!this.isRemote()) return undefined;
    try {
      return await getSessionViewer();
    } catch (error) {
      log.warn('ConversationManagerStore: starting a conversation without a viewer', { error });
      return undefined;
    }
  }

  private createSession(conversation: Conversation): PtySession {
    const handlers = makeFileLinkHandlers(conversation.projectId, conversation.taskId, {
      target: 'right',
    });
    let connector: FrontendPtyConnector;
    if (conversation.type === 'acp') {
      connector = createNoopConnector();
    } else {
      const tuiConnector = createTuiAgentsConnector(
        conversation.id,
        () => {
          const state = this.hostAccess?.state;
          return !state ? 0 : state.kind === 'ready' ? state.hostGeneration : undefined;
        },
        () => this.isRemote(),
        () => this.tuiSessionsWatch?.retry()
      );
      this.tuiConnectors.set(conversation.id, tuiConnector);
      this.tuiSessionsWatch?.adopt(tuiConnector.control);
      if (this.tuiSessions) tuiConnector.sessionChanged(this.tuiSessions[conversation.id]);
      connector = tuiConnector;
    }
    return new PtySession(
      makePtySessionId(conversation.projectId, conversation.taskId, conversation.id),
      undefined,
      handlers.onOpenFile,
      handlers.onOpenExternal,
      connector,
      () => this.hostAccess?.liveAction.kind !== 'disabled'
    );
  }
}

function conversationErrorMessage(
  error: { type: string; message?: string },
  fallback = `Conversation operation failed: ${error.type}`
): string {
  return error.message ?? fallback;
}

function createNoopConnector(): FrontendPtyConnector {
  return {
    connect() {
      return () => {};
    },
  };
}

type TuiAgentsConnector = FrontendPtyConnector & {
  control: SessionControl;
  /**
   * Applies the live record, or undefined when the current list does not have the session.
   *
   * Without session control this re-sends the pane's last requested size when the running PTY reports a
   * different one. A resize issued before the PTY spawns (e.g. a freshly
   * created task whose terminal mounts while its worktree is provisioning) is
   * rejected as not-found by the runtime, leaving the agent drawing at its
   * spawn size until something else resizes it.
   */
  sessionChanged(session: PublishedSession | undefined): void;
};

function createTuiAgentsConnector(
  conversationId: string,
  generation: () => number | undefined,
  isRemote: () => boolean,
  retry: () => void
): TuiAgentsConnector {
  let logBinding: ReplicaLog | null = null;
  let requestedSize: { cols: number; rows: number } | null = null;
  // One corrective resend per (spawn, target size) so a runtime that keeps
  // rejecting the resize is not hammered on every session-list update.
  let lastReconcileKey: string | null = null;
  let clientPromise: ReturnType<typeof getConversationsClient> | null = null;
  const client = () => {
    clientPromise ??= getConversationsClient();
    return clientPromise;
  };
  const resize: SessionControlTransport['resize'] = (cols, rows, viewer) => {
    requestedSize = { cols, rows };
    const input = { conversationId, cols, rows };
    void client().then((runtime) => runtime.tui.resize(viewer ? { ...input, viewer } : input));
  };
  const transport: SessionControlTransport = {
    sendInput(data) {
      const sentGeneration = generation();
      if (sentGeneration === undefined) return;
      void client()
        .then(async (runtime) => {
          if (generation() !== sentGeneration) return;
          const result = await runtime.tui.sendInput({ conversationId, data });
          if (!result.success) {
            log.warn('ConversationManagerStore: TUI input failed', {
              conversationId,
              error: result.error,
            });
          }
        })
        .catch((error) => {
          log.warn('ConversationManagerStore: failed to send TUI input', {
            conversationId,
            error,
          });
        });
    },
    resize,
    async takeControl(input) {
      return (await client()).tui.takeControl({ conversationId, ...input });
    },
    async uploadImage(image) {
      return (await client()).tui.uploadImage({ conversationId }, image);
    },
  };
  const control = new SessionControl({ transport, isRemote, retry });
  return {
    control,
    async connect(terminal: Terminal) {
      const runtime = await client();
      logBinding = new ReplicaLog(runtime.tui.output.handle({ conversationId }), {
        store: createXtermLogSink(terminal, () => control.beginReplay()),
      });
      await logBinding.ready;
      return () => {
        void logBinding?.dispose();
        logBinding = null;
      };
    },
    sendInput: (data, origin) => control.sendInput(data, origin),
    resize: (cols, rows) => control.requestSize(cols, rows),
    sessionChanged(session) {
      control.update(session);
      const target = requestedSize;
      // Remote sessions reconcile in SessionControl, which knows who may set the size.
      if (session?.status !== 'running' || !target || control.isShared) return;
      if (session.cols === target.cols && session.rows === target.rows) return;
      const key = `${session.startedAt}:${target.cols}x${target.rows}`;
      if (key === lastReconcileKey) return;
      lastReconcileKey = key;
      resize(target.cols, target.rows);
    },
  };
}

export class ConversationStore {
  data: Conversation;
  status: AgentStatus;
  seen: boolean;
  lastNotificationType: NotificationType | null = null;

  constructor(conversation: Conversation) {
    this.data = conversation;
    this.status = conversation.agentStatus ?? 'idle';
    this.seen = conversation.agentStatusSeen ?? true;
    makeObservable(this, {
      data: observable,
      status: observable,
      seen: observable,
      lastNotificationType: observable,
      setStatus: action,
      setAwaitingInput: action,
      setWorking: action,
      clearWorking: action,
      markSeen: action,
      isInitialConversation: computed,
      indicatorStatus: computed,
    });
  }

  get isInitialConversation(): boolean {
    return this.data.isInitialConversation === true;
  }

  get indicatorStatus(): AgentStatus | null {
    if (this.status === 'working') return 'working';
    if (this.seen) return null;
    if (this.status === 'awaiting-input') return 'awaiting-input';
    if (this.status === 'error') return 'error';
    if (this.status === 'completed') return 'completed';
    return null;
  }

  setStatus(status: AgentStatus) {
    this.status = status;
    this.seen = status === 'idle' || status === 'working';
    if (status !== 'awaiting-input') {
      this.lastNotificationType = null;
    }
  }

  setAwaitingInput(notificationType: NotificationType) {
    this.lastNotificationType = notificationType;
    this.setStatus('awaiting-input');
  }

  setWorking() {
    if (this.status === 'awaiting-input' && this.lastNotificationType === 'permission_prompt') {
      return;
    }
    this.lastNotificationType = null;
    this.setStatus('working');
  }

  clearWorking() {
    if (this.status === 'working' || this.status === 'awaiting-input') {
      this.setStatus('idle');
    }
  }

  markSeen() {
    this.seen = true;
    void getConversationsClient().then((client) =>
      client.markConversationSeen({ conversationId: this.data.id })
    );
  }

  dispose() {
    // Session is managed by ConversationManagerStore.sessions — nothing to do here.
  }
}
