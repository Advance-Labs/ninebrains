import { hostRef } from '@emdash/core/primitives/host/api';
import type { TerminalShellId } from '@emdash/core/primitives/terminal-shell/api';
import {
  findTerminalSession,
  type TerminalSessionState,
} from '@emdash/core/runtimes/terminals/api';
import type { Disposable } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import { observe, remote } from '@emdash/wire/state';
import type { Terminal as XtermTerminal } from '@xterm/xterm';
import { computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { makeFileLinkHandlers } from '@core/features/editor/api/browser/open-file-in-file-editor';
import {
  classifyLiveRuntimeObservation,
  type LiveRuntimeObservation,
} from '@core/features/projects/api/browser/live-runtime-observation';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import { getAppSettingValueSnapshot } from '@core/features/settings/api/browser/app-settings-client';
import { terminalsContract, type TerminalRuntimeKey } from '@core/features/terminals/api';
import {
  getTerminalsClient,
  type TerminalsClient,
} from '@core/features/terminals/api/browser/client';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
import {
  SessionControl,
  type SessionControlTransport,
} from '@core/features/terminals/api/browser/pty/session-control';
import { hostSupportsSessionControl } from '@core/features/terminals/api/browser/pty/session-control-support';
import { SessionListWatch } from '@core/features/terminals/api/browser/pty/session-list-watch';
import { getSessionViewer } from '@core/features/terminals/api/browser/pty/session-viewer';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import { log } from '@core/primitives/logging/browser/logger';
import { makePtySessionId } from '@core/primitives/pty/api';
import { type CreateTerminalParams, type Terminal } from '@core/primitives/terminals/api';
import { nextTerminalName } from '../../../browser/task-terminal/terminal-tabs';

export class TerminalManagerStore implements Disposable {
  readonly projectId: string;
  readonly taskId: string;
  /** Data layer: plain Terminal records loaded from the main process. */
  readonly list: Resource<Terminal[]>;
  /** Data stores keyed by terminal id — populated by reaction on list.data. */
  terminals = observable.map<string, TerminalStore>();
  /** Session layer keyed by terminal id — created alongside data, connected lazily. */
  sessions = observable.map<string, PtySession>();
  // Shallow: TerminalKey values must stay plain objects so they can be
  // structured-cloned when posted over the wire (MobX proxies cannot).
  runtimeKeys = observable.map<string, TerminalRuntimeKey>({}, { deep: false });
  private readonly _disposeReaction: () => void;
  private readonly _disposeHostReaction: () => void;
  /** Control of terminals on a remote host, which other computers may share. Empty locally. */
  private readonly controls = new Map<string, SessionControl>();
  private readonly sessionKeys = new Map<string, string>();
  private liveSessions: Record<string, TerminalSessionState> | null = null;
  private liveSessionsWatch: SessionListWatch | null = null;
  private readonly stopListening: () => void;
  /** Terminals a call from this window is changing. A read cannot tell their outcome yet. */
  private readonly changing = new Map<string, number>();
  /** Counts starts and ends of those calls, to spot a read that overlapped one. */
  private changeCount = 0;
  private appliedWhileChanging = false;

  constructor(
    projectId: string,
    taskId: string,
    readonly hostAccess?: ProjectHostAccess,
    /** Set when the project is on a remote host. */
    private readonly connectionId?: string
  ) {
    this.projectId = projectId;
    this.taskId = taskId;

    this.list = new Resource<Terminal[]>(async () => {
      const client = await getTerminalsClient();
      for (;;) {
        const changeCount = this.changeCount;
        const result = await client.list({ projectId, taskId });
        if (!result.success) throw new Error(terminalErrorMessage(result.error));
        if (changeCount === this.changeCount) return result.data;
      }
    }, [{ kind: 'demand' }]);

    makeObservable(this, {
      terminals: observable,
      sessions: observable,
      runtimeKeys: observable,
      isLoaded: computed,
      observation: computed,
    });

    // Sync terminals and sessions maps whenever the resource data changes.
    // fireImmediately ensures the reaction runs once on construction to establish
    // the dependency on list.data, which triggers the demand-strategy load.
    this._disposeReaction = reaction(
      () => this.list.data,
      (data) => {
        if (!data) return;
        runInAction(() => {
          if (this.changing.size > 0) this.appliedWhileChanging = true;
          const incomingIds = new Set(data.map((t) => t.id));

          // Add new entries (no connect()) and take over names changed elsewhere.
          for (const terminal of data) {
            if (this.changing.has(terminal.id)) continue;
            const store = this.terminals.get(terminal.id);
            if (!store) {
              this.terminals.set(terminal.id, new TerminalStore(terminal));
            } else if (store.data.name !== terminal.name) {
              store.data.name = terminal.name;
            }
            if (!this.sessions.has(terminal.id)) {
              this.sessions.set(terminal.id, this.createSession(terminal));
            }
          }

          // Remove stale entries. This only closes our view; the host keeps or ends the session.
          const staleIds = Array.from(this.terminals.keys()).filter(
            (id) => !incomingIds.has(id) && !this.changing.has(id)
          );
          for (const id of staleIds) {
            this.sessions.get(id)?.destroy();
            this.sessions.delete(id);
            this.terminals.delete(id);
            this.controls.delete(id);
          }
        });
      },
      { fireImmediately: true }
    );
    const initialHost = this.hostAccess?.state;
    let lastHostGeneration = initialHost?.kind === 'ready' ? initialHost.hostGeneration : undefined;
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        if (state?.kind !== 'ready') {
          // Another computer can take over meanwhile, so what is known about control is void.
          this.liveSessionsWatch?.stop();
          return;
        }
        this.list.invalidate();
        const changed = lastHostGeneration !== state.hostGeneration;
        lastHostGeneration = state.hostGeneration;
        if (changed) this.liveSessionsWatch?.stop();
        this.liveSessionsWatch?.start();
        for (const session of this.sessions.values()) {
          if (!changed) {
            session.resumeIfRequested();
            continue;
          }
          void session.refreshAttachment().catch((error) => {
            log.warn('Terminal attachment recovery failed', { error });
          });
        }
      }
    );
    this.stopListening = this.listenForChanges();
  }

  /** Terminals created, renamed or removed on another computer. */
  private listenForChanges(): () => void {
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    const reload = () => {
      // Nothing has asked for the list yet; its first read will be current.
      if (this.list.data !== null || this.list.loading) this.list.invalidate();
    };
    void getTerminalsClient()
      .then((client) =>
        client.events.subscribe(undefined, {
          onEvent: (event) => {
            if (event.taskId === this.taskId && event.projectId === this.projectId) reload();
          },
          onGap: reload,
        })
      )
      .then((stop) => {
        if (stopped) stop();
        else unsubscribe = stop;
      })
      .catch((error) => log.warn('TerminalManagerStore: no terminal events', { error }));
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  }

  /** Keeps a list read during `change` from undoing what this window already shows. */
  private async whileChanging<T>(terminalId: string, change: () => Promise<T>): Promise<T> {
    this.changing.set(terminalId, (this.changing.get(terminalId) ?? 0) + 1);
    this.changeCount += 1;
    try {
      return await change();
    } finally {
      const others = (this.changing.get(terminalId) ?? 1) - 1;
      if (others > 0) this.changing.set(terminalId, others);
      else this.changing.delete(terminalId);
      this.changeCount += 1;
      if (this.changing.size === 0 && this.appliedWhileChanging) {
        this.appliedWhileChanging = false;
        this.list.invalidate();
      }
    }
  }

  get isLoaded(): boolean {
    return this.list.data !== null;
  }

  get observation(): LiveRuntimeObservation<Terminal[]> {
    return classifyLiveRuntimeObservation(
      this.hostAccess?.state ?? { kind: 'ready', hostGeneration: 0 },
      this.list.data ?? undefined
    );
  }

  async createTerminal(params: CreateTerminalParams): Promise<Terminal> {
    return this.whileChanging(params.id, () => this.create(params));
  }

  private async create(params: CreateTerminalParams): Promise<Terminal> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const defaultShell = getAppSettingValueSnapshot('terminal')?.defaultShell ?? 'system';
    const optimistic: Terminal = {
      id: params.id,
      projectId: params.projectId,
      taskId: params.taskId,
      shellId: params.shell ?? defaultShell,
      name: params.name,
    };

    runInAction(() => {
      this.terminals.set(params.id, new TerminalStore(optimistic));
      this.sessions.set(params.id, this.createSession(optimistic));
    });

    try {
      const client = await getTerminalsClient();
      const result = await client.create(await this.withViewer(params));
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
      const { terminal, key, sessionKey } = result.data;
      runInAction(() => {
        const store = this.terminals.get(params.id);
        if (store) {
          Object.assign(store.data, terminal);
        }
        this.runtimeKeys.set(params.id, key);
      });
      this.watchSession(params.id, key, sessionKey);
      return terminal;
    } catch (err) {
      runInAction(() => {
        this.sessions.get(params.id)?.destroy();
        this.sessions.delete(params.id);
        this.terminals.delete(params.id);
        this.controls.delete(params.id);
      });
      throw err;
    }
  }

  async createDefaultTerminal(shell?: TerminalShellId, name?: string): Promise<Terminal> {
    name ??= nextTerminalName(Array.from(this.terminals.values()).map((t) => t.data.name));
    const id = crypto.randomUUID();
    const params: CreateTerminalParams = {
      id,
      projectId: this.projectId,
      taskId: this.taskId,
      name,
    };
    if (shell !== undefined) params.shell = shell;
    return this.createTerminal(params);
  }

  /** Types into the terminal's shell. Input sent before the prompt is up is buffered by the PTY. */
  async sendInput(terminalId: string, data: string): Promise<void> {
    const key = await this.ensureRuntimeKey(terminalId);
    // Somebody asked for this input here, so it takes control just as typing would.
    const control = this.controls.get(terminalId);
    if (control?.isShared && !(await control.takeControl())) {
      throw new Error('Could not take control of the terminal.');
    }
    const result = await (await getTerminalsClient()).sendInput({ ...key, data });
    if (!result.success) throw new Error(terminalErrorMessage(result.error));
  }

  async deleteTerminal(terminalId: string): Promise<void> {
    return this.whileChanging(terminalId, () => this.delete(terminalId));
  }

  private async delete(terminalId: string): Promise<void> {
    const store = this.terminals.get(terminalId);
    const session = this.sessions.get(terminalId);
    if (!store) return;

    runInAction(() => {
      this.terminals.delete(terminalId);
      this.sessions.delete(terminalId);
    });

    try {
      const result = await (
        await getTerminalsClient()
      ).delete({
        projectId: this.projectId,
        taskId: this.taskId,
        terminalId,
      });
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
      session?.destroy();
      this.controls.delete(terminalId);
    } catch (err) {
      runInAction(() => {
        this.terminals.set(terminalId, store);
        if (session) this.sessions.set(terminalId, session);
      });
      throw err;
    }
  }

  async hydrateTerminal(terminalId: string): Promise<void> {
    const hydrated = this.hydrate(terminalId);
    this.controls.get(terminalId)?.expectStart(hydrated); // it restarts a shell that exited
    return hydrated;
  }

  private async hydrate(terminalId: string): Promise<void> {
    const store = this.terminals.get(terminalId);
    if (!store) return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    // A terminal that is not on screen must not become this computer's.
    const viewer = this.controls.get(terminalId)?.visibleViewer;
    const result = await (
      await getTerminalsClient()
    ).hydrate({
      projectId: this.projectId,
      taskId: this.taskId,
      terminalId,
      ...(viewer && { viewer }),
    });
    if (!result.success) throw new Error(terminalErrorMessage(result.error));
    runInAction(() => {
      this.runtimeKeys.set(terminalId, result.data.key);
    });
    this.watchSession(terminalId, result.data.key, result.data.sessionKey);
  }

  dispose(): void {
    this._disposeReaction();
    this._disposeHostReaction();
    this.stopListening();
    this.liveSessionsWatch?.stop();
    this.liveSessionsWatch = null;
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.list.dispose();
  }

  async renameTerminal(terminalId: string, name: string): Promise<void> {
    return this.whileChanging(terminalId, () => this.rename(terminalId, name));
  }

  private async rename(terminalId: string, name: string): Promise<void> {
    const store = this.terminals.get(terminalId);
    if (!store) return;

    const previousName = store.data.name;

    runInAction(() => {
      store.data.name = name;
    });

    try {
      const result = await (await getTerminalsClient()).rename({ terminalId, name });
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
    } catch (err) {
      runInAction(() => {
        store.data.name = previousName;
      });
      throw err;
    }
  }

  private async withViewer(params: CreateTerminalParams) {
    if (this.connectionId === undefined) return params;
    try {
      return { ...params, viewer: await getSessionViewer() };
    } catch (error) {
      log.warn('TerminalManagerStore: creating a terminal without a viewer', { error });
      return params;
    }
  }

  private watchSession(terminalId: string, key: TerminalRuntimeKey, sessionKey: string): void {
    if (!this.controls.has(terminalId)) return;
    this.sessionKeys.set(terminalId, sessionKey);
    this.applyLiveSessions();
    this.liveSessionsWatch ??= this.createSessionsWatch(key.workspaceId);
    this.liveSessionsWatch.start();
  }

  private createSessionsWatch(workspaceId: string): SessionListWatch {
    const watch = new SessionListWatch({
      label: `terminal-manager:sessions:${workspaceId}`,
      controls: () => this.controls.values(),
      supportsControl: async () =>
        this.connectionId === undefined
          ? undefined
          : hostSupportsSessionControl(hostRef('remote', this.connectionId)),
      subscribe: async (scope, failed) => {
        const client = await getTerminalsClient();
        if (scope.disposed) return;
        const sessions = remote(terminalsContract.sessions, client.sessions, { scope });
        observe(
          sessions({ workspaceId }).states.list,
          (snapshot) => {
            if (snapshot.status === 'error') {
              failed(snapshot.error);
            } else if (snapshot.value) {
              watch.succeeded();
              this.liveSessions = snapshot.value;
              this.applyLiveSessions();
            }
          },
          { scope }
        );
      },
      onLost: () => {
        this.liveSessions = null;
      },
      onFailed: (error) =>
        log.warn('TerminalManagerStore: live sessions unavailable, retrying', { error }),
    });
    return watch;
  }

  private applyLiveSessions(): void {
    const sessions = this.liveSessions;
    if (!sessions) return;
    const records = Object.values(sessions);
    // An older server never reports a controller. Say so once, rather than searching its list,
    // which uses other keys, on every chunk of output.
    const unsupported =
      records.length > 0 && records.every((session) => session.controller === undefined);
    for (const [terminalId, control] of this.controls) {
      if (unsupported) {
        control.markUnsupported();
        continue;
      }
      const sessionKey = this.sessionKeys.get(terminalId);
      if (sessionKey) control.update(findTerminalSession(sessions, sessionKey));
    }
  }

  private createSession(terminal: Terminal): PtySession {
    const handlers = makeFileLinkHandlers(terminal.projectId, terminal.taskId);
    return new PtySession(
      makePtySessionId(terminal.projectId, terminal.taskId, terminal.id),
      () => this.hydrateTerminal(terminal.id),
      handlers.onOpenFile,
      handlers.onOpenExternal,
      createTerminalsConnector(
        () => this.ensureRuntimeKey(terminal.id),
        () => {
          const state = this.hostAccess?.state;
          return !state ? 0 : state.kind === 'ready' ? state.hostGeneration : undefined;
        },
        this.connectionId === undefined
          ? undefined
          : {
              onControl: (control) => {
                this.controls.set(terminal.id, control);
                this.liveSessionsWatch?.adopt(control);
              },
              retry: () => this.liveSessionsWatch?.retry(),
            }
      ),
      () => this.hostAccess?.liveAction.kind !== 'disabled'
    );
  }

  private async ensureRuntimeKey(terminalId: string): Promise<TerminalRuntimeKey> {
    const existing = this.runtimeKeys.get(terminalId);
    if (existing) return existing;
    await this.hydrateTerminal(terminalId);
    const key = this.runtimeKeys.get(terminalId);
    if (!key) throw new Error(`Terminal ${terminalId} did not hydrate`);
    return key;
  }
}

export class TerminalStore {
  data: Terminal;

  constructor(terminal: Terminal) {
    this.data = terminal;
    makeObservable(this, { data: observable });
  }
}

function terminalErrorMessage(error: { type: string; message?: string }): string {
  return error.message ?? `Terminal operation failed: ${error.type}`;
}

function createTerminalsConnector(
  key: () => Promise<TerminalRuntimeKey>,
  generation: () => number | undefined,
  shared?: { onControl: (control: SessionControl) => void; retry: () => void }
): FrontendPtyConnector {
  let logBinding: ReplicaLog | null = null;
  let runtimePromise: Promise<TerminalsClient> | null = null;
  const runtime = () => {
    runtimePromise ??= getTerminalsClient();
    return runtimePromise;
  };

  const transport: SessionControlTransport = {
    sendInput(data) {
      const sentGeneration = generation();
      if (sentGeneration === undefined) return;
      void Promise.all([runtime(), key()])
        .then(async ([terminalsRuntime, terminalKey]) => {
          if (generation() !== sentGeneration) return;
          const result = await terminalsRuntime.sendInput({ ...terminalKey, data });
          if (!result.success) {
            log.warn('TerminalManagerStore: terminal input failed', {
              terminalId: terminalKey.terminalId,
              error: result.error,
            });
          }
        })
        .catch((error) => {
          log.warn('TerminalManagerStore: failed to send terminal input', { error });
        });
    },
    resize(cols, rows, viewer) {
      void Promise.all([runtime(), key()])
        .then(async ([terminalsRuntime, terminalKey]) => {
          const size = { ...terminalKey, cols, rows };
          const result = await terminalsRuntime.resize(viewer ? { ...size, viewer } : size);
          if (!result.success) {
            log.warn('TerminalManagerStore: terminal resize failed', {
              terminalId: terminalKey.terminalId,
              error: result.error,
            });
          }
        })
        .catch((error) => {
          log.warn('TerminalManagerStore: failed to resize terminal', { error });
        });
    },
    async takeControl(input) {
      const [terminalsRuntime, terminalKey] = await Promise.all([runtime(), key()]);
      return terminalsRuntime.takeControl({ ...terminalKey, ...input });
    },
    async uploadImage(image) {
      const [terminalsRuntime, terminalKey] = await Promise.all([runtime(), key()]);
      return terminalsRuntime.uploadImage(terminalKey, image);
    },
  };
  const control =
    shared && new SessionControl({ transport, isRemote: () => true, retry: shared.retry });
  if (control) shared.onControl(control);

  return {
    control,
    async connect(terminal: XtermTerminal) {
      const [terminalsRuntime, terminalKey] = await Promise.all([runtime(), key()]);
      logBinding = new ReplicaLog(terminalsRuntime.output.handle(terminalKey), {
        store: createXtermLogSink(terminal, control && (() => control.beginReplay())),
      });
      await logBinding.ready;
      return () => {
        void logBinding?.dispose();
        logBinding = null;
      };
    },
    sendInput(data, origin) {
      if (control) control.sendInput(data, origin);
      else transport.sendInput(data);
    },
    resize(cols, rows) {
      if (control) control.requestSize(cols, rows);
      else transport.resize(cols, rows);
    },
  };
}
