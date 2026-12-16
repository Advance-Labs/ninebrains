import { err, ok, type Result } from '@emdash/shared';
import { createScope, KeyedMutex, type Scope } from '@emdash/shared/concurrency';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { LiveLogSource } from '@emdash/wire/live';
import { type LeasedLiveModelProvider, type LiveSource } from '@emdash/wire/rpc';
import { cell, expose, peek, type Cell } from '@emdash/wire/state';
import { z } from 'zod';
import type { IExecutionContext } from '#primitives/exec/api';
import type { KeyValueStore } from '#primitives/kv/api';
import { resourceKeyFromFileRef } from '#primitives/path/api';
import {
  claimControl,
  decideResize,
  type SessionController,
  type SessionImageUploadError,
  type SessionImageUploadResult,
  type SessionViewer,
} from '#primitives/session-control/api';
import type {
  ResolvedShellProfile,
  TerminalShellAvailability,
  TerminalShellId,
  TerminalShellResolver,
} from '#primitives/terminal-shell/api';
import {
  terminalKeySchema,
  terminalSessionKey,
  terminalSizeSchema,
  terminalsContract,
  type KillTmuxSessionsInput,
  type ShellAvailabilityFailedError,
  type StartTerminalInput,
  type StartTerminalSpec,
  type TerminalDevServer,
  type TerminalKey,
  type TerminalNotFoundError,
  type TerminalRuntimeError,
  type TerminalSessionState,
  type TerminalStartFailedError,
  type TerminalTakeControlError,
  type TerminalTakeControlInput,
} from '#runtimes/terminals/api';
import {
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type TerminalPortProbe,
} from '#services/preview-detection/node';
import {
  buildTerminalEnv,
  findTmuxSessionNames,
  findTmuxSessionNamesByIdentity,
  killTmuxSession,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  requestedTmuxIdentities,
  tmuxSessionIdentity,
  findLegacyDefaultSocketSessions,
  type PtyExitInfo,
  resolveTmuxSession,
  TmuxServerSupervisor,
  isTmuxServerLoss,
  resolveLocalPtySpawn,
  PtyRegistry,
  type PtySession,
  type PtySpawner,
  type TmuxSessionQuery,
} from '#services/pty/api';
import type { SessionImageFile, SessionImageStore } from '#services/session-images/node';
import type {
  ActivityFields,
  DeactivationCause,
  IdlePolicyConfig,
  SessionLifecycle,
  SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import type { UserShellEnv } from '#services/shell-env/api';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

type SessionsCell = Cell<Record<string, TerminalSessionState>>;
type DevServersCell = Cell<Record<string, TerminalDevServer>>;

type InteractiveTerminalConfig = {
  key: TerminalKey;
  spec: StartTerminalSpec;
};

type OutputLog = { source: LiveLogSource; subscribers: number };

/**
 * A tmux shell that can outlive this process. Holds no environment: that may contain secrets,
 * and the shell already has it.
 */
const survivingShellSchema = z.object({
  key: terminalKeySchema,
  cwd: z.string().min(1),
  ...terminalSizeSchema.shape,
});

/** Thrown when a shell was to be reattached and tmux no longer has it. */
class ShellGoneError extends Error {}

type PreviewOutputSource = {
  emitData(chunk: string): void;
  emitExit(): void;
  dispose(): void;
};

export type TerminalsRuntimeOptions = {
  spawner: PtySpawner;
  userEnv: () => Promise<UserShellEnv>;
  exec?: IExecutionContext;
  createExecutionContext?: (env: UserShellEnv) => IExecutionContext;
  scope?: Scope;
  clock?: Clock;
  portProbe?: TerminalPortProbe;
  lifecycle?: TerminalsRuntimeLifecycleOptions;
  shellResolver?: TerminalShellResolver;
  createShellResolver?: (env: UserShellEnv) => TerminalShellResolver;
  logger?: Logger;
  /**
   * Several desktops share this host, so one viewer at a time owns a terminal's size. Off for
   * the desktop's own worker, which then publishes no `controller` at all.
   */
  sessionControl?: boolean;
  /** Where pasted images go. Absent: uploads are refused. */
  images?: SessionImageStore;
  /**
   * Remembers tmux shells across restarts of this process, so `restore` can list them again.
   * Without it a shell nobody reopens would be invisible to workspace teardown and never end.
   */
  survivors?: KeyValueStore;
};

export type TerminalsRuntimeLifecycleOptions = {
  terminal?: IdlePolicyConfig;
  sweepIntervalMs?: number;
};

export class TerminalsRuntime {
  private readonly sessionsList: SessionsCell = cell({});
  private readonly devServersList: DevServersCell = cell({});
  readonly sessionsHost: LeasedLiveModelProvider<typeof terminalsContract.sessions> = expose(
    terminalsContract.sessions,
    { list: this.sessionsList },
    { publish: { list: 'diff' } }
  );
  readonly devServersHost: LeasedLiveModelProvider<typeof terminalsContract.devServers> = expose(
    terminalsContract.devServers,
    { list: this.devServersList },
    { publish: { list: 'diff' } }
  );

  private readonly registry: PtyRegistry;
  private readonly loadUserEnv: () => Promise<UserShellEnv>;
  private readonly exec: IExecutionContext | undefined;
  private readonly createExecutionContext: ((env: UserShellEnv) => IExecutionContext) | undefined;
  private readonly scope: Scope;
  private readonly clock: Clock;
  private readonly portProbe: TerminalPortProbe | undefined;
  private readonly shellResolver: TerminalShellResolver | undefined;
  private readonly createShellResolver: ((env: UserShellEnv) => TerminalShellResolver) | undefined;
  private readonly logger: Logger;
  private readonly lifecycle: SessionLifecycle;
  private readonly logs = new Map<string, OutputLog>();
  private readonly sessionKeys = new Map<string, TerminalKey>();
  private readonly interactiveConfigs = new Map<string, InteractiveTerminalConfig>();
  private readonly startCounts = new Map<string, number>();
  private readonly previewSources = new Map<string, PreviewOutputSource>();
  /** Who owns each terminal's size and keyboard. Kept across a restart of the shell. */
  private readonly controllers = new Map<string, SessionController>();
  private readonly sessionControl: boolean;
  private readonly images: SessionImageStore | undefined;
  private readonly survivors: KeyValueStore | undefined;
  /** Serializes start and kill per terminal, so two desktops opening one shell share it. */
  private readonly sessionMutex = new KeyedMutex();
  /**
   * Attributes a tmux-backed terminal's exit to the tmux server's own lifecycle.
   *
   * Without this the app cannot tell a session that finished from one destroyed when the
   * server underneath it died, because the spawn line is fail-open: a dead server is
   * silently replaced by a fresh one on the next start, and the user just sees empty
   * panes. This is the only place that difference is recorded.
   */
  private readonly tmuxSupervisor: TmuxServerSupervisor;
  /** Guards the one-shot legacy-socket report; the answer cannot change usefully. */
  private reportedLegacyTmuxSessions = false;

  constructor(options: TerminalsRuntimeOptions) {
    this.registry = new PtyRegistry(options.spawner, {
      onSessionChanged: (key, session) => this.syncSession(key, session),
    });
    this.loadUserEnv = options.userEnv;
    this.exec = options.exec;
    this.createExecutionContext = options.createExecutionContext;
    this.scope = options.scope ?? createScope({ label: 'terminals-runtime' });
    this.clock = options.clock ?? systemClock;
    this.portProbe = options.portProbe;
    this.shellResolver = options.shellResolver;
    this.createShellResolver = options.createShellResolver;
    this.logger = options.logger ?? noopLogger;
    this.sessionControl = options.sessionControl ?? false;
    this.images = options.images;
    this.survivors = options.survivors;
    this.tmuxSupervisor = new TmuxServerSupervisor({
      // The runtime's own context path, so a context it had to build is disposed on the
      // way out instead of outliving the probe that borrowed it.
      exec: (operation) => this.withExecutionContext(operation),
      // warn, not info: the desktop file logger keeps warn and above, so a server death
      // survives into the log a user can actually send back after the fact.
      onServerChange: (change) =>
        this.logger.warn('terminals: tmux server changed underneath live sessions', {
          change: change.type,
          ...('previousServerPid' in change ? { previousServerPid: change.previousServerPid } : {}),
          ...('serverPid' in change ? { serverPid: change.serverPid } : {}),
          ...('lostSessions' in change ? { lostSessions: change.lostSessions.length } : {}),
        }),
    });
    this.lifecycle = createSessionLifecycle({
      name: 'TerminalsRuntime',
      logger: this.logger,
      clock: this.clock,
      scope: this.scope,
      // User shells never idle out by default; the sweeper is policy-inert by design.
      idlePolicy: options.lifecycle?.terminal ?? { kind: 'always' },
      ...(options.lifecycle?.sweepIntervalMs !== undefined
        ? { sweepIntervalMs: options.lifecycle.sweepIntervalMs }
        : {}),
      entries: () => this.sessionKeys.keys(),
      snapshot: (sessionKey) => this.lifecycleSnapshot(sessionKey),
      syncListEntry: (sessionKey, activity) => this.syncActivity(sessionKey, activity),
      deactivate: (sessionKey, cause) => this.killSession(sessionKey, cause),
      evictSteps: [
        { name: 'preview-detection', run: (key) => this.closePreviewSource(key) },
        {
          name: 'pty-registry',
          run: (key) => {
            this.registry.dispose(key);
          },
        },
        {
          name: 'output-log',
          run: (key) => {
            const log = this.logs.get(key);
            log?.source.reseed();
            // Viewers stay subscribed across a restart. The next shell must write to the
            // source they hold, so only an unwatched one is dropped.
            if (!log?.subscribers) this.logs.delete(key);
          },
        },
        {
          name: 'session-key',
          run: (key) => {
            this.sessionKeys.delete(key);
          },
        },
        {
          name: 'interactive-config',
          run: (key) => {
            this.interactiveConfigs.delete(key);
          },
        },
        {
          name: 'start-count',
          run: (key) => {
            this.startCounts.delete(key);
          },
        },
        { name: 'sessions-list-entry', run: (key) => this.removeSessionListEntry(key) },
      ],
    });
    this.scope.add(() => this.dispose());
  }

  async start(input: StartTerminalInput): Promise<Result<void, TerminalStartFailedError>> {
    const sessionKey = terminalSessionKey(input.key);
    return this.sessionMutex.runExclusive(sessionKey, async () => {
      const existing = this.registry.get(sessionKey);
      // Attaching does not take control: `takeControl` is the only way to.
      if (existing && !existing.exited) return ok(undefined);
      if (existing) {
        // Restart of a retained exited terminal: evict-then-create. The start
        // count survives eviction so the renderer still sees a restart.
        const startCount = this.startCounts.get(sessionKey) ?? 0;
        await this.lifecycle.evict(sessionKey, { cause: 'restart' });
        if (startCount > 0) this.startCounts.set(sessionKey, startCount);
      }
      if (this.sessionControl && input.viewer) this.claim(sessionKey, input.viewer);

      try {
        await this.spawnInteractiveTerminal(sessionKey, input.key, input.spec);
      } catch (error) {
        this.controllers.delete(sessionKey);
        await this.lifecycle.evict(sessionKey, { cause: 'start-failed' });
        return err({
          type: 'terminal-start-failed',
          message: error instanceof Error ? error.message : String(error),
        });
      }
      await this.rememberSurvivor(sessionKey, input);
      return ok(undefined);
    });
  }

  /**
   * Reattaches to the tmux shells that outlived the previous process, and forgets the ones that
   * did not. Nobody is watching them yet, so nobody controls them.
   */
  async restore(): Promise<void> {
    const stored = await this.survivors?.getAll();
    if (!stored) return;
    if (!stored.success) {
      this.logger.warn('terminals: could not read the surviving shells', { error: stored.error });
      return;
    }
    for (const sessionKey of Object.keys(stored.data)) {
      await this.sessionMutex.runExclusive(sessionKey, () => this.restoreShell(sessionKey));
    }
    // Other shells died with the previous process, and their images with them.
    const alive = () => [...Object.keys(stored.data), ...this.sessionKeys.keys()];
    await this.images?.retain(alive).catch((error: unknown) => {
      this.logger.warn('terminals: could not clean up images', { error: String(error) });
    });
  }

  private async restoreShell(sessionKey: string): Promise<void> {
    if (this.registry.get(sessionKey)) return;
    // Read again under the lock: the shell may have been killed while this one waited.
    const stored = await this.survivors?.get(sessionKey);
    if (!stored?.success || !stored.data) return;
    const parsed = survivingShellSchema.safeParse(stored.data);
    if (!parsed.success) {
      await this.survivors?.delete(sessionKey);
      return;
    }
    const { key, ...shell } = parsed.data;
    try {
      const spec = { ...shell, env: {}, tmux: true };
      await this.spawnInteractiveTerminal(sessionKey, key, spec, { onlyExisting: true });
    } catch (error) {
      await this.lifecycle.evict(sessionKey, { cause: 'start-failed' });
      if (error instanceof ShellGoneError) {
        await this.survivors?.delete(sessionKey);
        await this.images?.remove(sessionKey);
        return;
      }
      // Unknown, not gone. Keep the record so that a later start or restart can find the shell.
      this.logger.warn('terminals: could not reattach a surviving shell', {
        terminalId: key.id,
        error: String(error),
      });
    }
  }

  async getShellAvailability(): Promise<
    Result<TerminalShellAvailability[], ShellAvailabilityFailedError>
  > {
    try {
      const shellResolver = await this.shellResolverFor();
      if (!shellResolver) {
        return err({
          type: 'shell-availability-failed',
          message: 'No shell resolver is configured for this terminals runtime',
        });
      }
      return ok(await shellResolver.getAvailability());
    } catch (error) {
      return err({
        type: 'shell-availability-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  outputLog(key: TerminalKey): LiveSource {
    const sessionKey = terminalSessionKey(key);
    return {
      snapshot: async () => this.logFor(sessionKey).source.snapshot(),
      subscribe: (cb) => {
        const log = this.logFor(sessionKey);
        log.subscribers++;
        this.lifecycle.attach(sessionKey);
        const unsubscribe = log.source.subscribe(cb);
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          unsubscribe();
          this.lifecycle.detach(sessionKey);
          log.subscribers--;
          const unused = !log.subscribers && !this.sessionKeys.has(sessionKey);
          if (unused && this.logs.get(sessionKey) === log) this.logs.delete(sessionKey);
        };
      },
    };
  }

  sendInput(key: TerminalKey, data: string): Result<void, TerminalNotFoundError> {
    const sessionKey = terminalSessionKey(key);
    if (!this.registry.write(sessionKey, data)) return notRunning(key);
    this.lifecycle.recordInput(sessionKey);
    return ok(undefined);
  }

  resize(
    key: TerminalKey,
    cols: number,
    rows: number,
    viewer?: SessionViewer
  ): Result<void, TerminalNotFoundError> {
    const sessionKey = terminalSessionKey(key);
    const session = this.registry.get(sessionKey);
    if (!session) return notRunning(key);
    if (this.sessionControl) {
      const current = this.controllers.get(sessionKey) ?? null;
      const decision = decideResize(current, viewer, this.clock.now());
      if (!decision) return ok(undefined);
      if (decision.controller) this.controllers.set(sessionKey, decision.controller);
    }
    session.resize(cols, rows);
    this.syncSession(sessionKey, session);
    return ok(undefined);
  }

  takeControl(input: TerminalTakeControlInput): Result<void, TerminalTakeControlError> {
    if (!this.sessionControl) {
      return err({
        type: 'terminal-runtime-error',
        message: 'Session control is not available on this host',
      });
    }
    const sessionKey = terminalSessionKey(input.key);
    const session = this.registry.get(sessionKey);
    if (!session || session.exited) return notRunning(input.key);
    this.claim(sessionKey, input.viewer);
    session.resize(input.cols, input.rows);
    this.syncSession(sessionKey, session);
    return ok(undefined);
  }

  async uploadImage(
    key: TerminalKey,
    file: SessionImageFile
  ): Promise<Result<SessionImageUploadResult, SessionImageUploadError>> {
    if (!this.images) {
      return err({
        type: 'upload-unavailable',
        message: 'Image upload is not available on this host',
      });
    }
    const sessionKey = terminalSessionKey(key);
    const session = this.registry.get(sessionKey);
    if (!session || session.exited) return notRunning(key);
    const stored = await this.images.put(sessionKey, file);
    if (!this.sessionKeys.has(sessionKey)) {
      // Killed while the upload ran: its cleanup has already been and gone.
      await this.images.remove(sessionKey);
      return notRunning(key);
    }
    return stored;
  }

  async kill(key: TerminalKey): Promise<Result<void, TerminalNotFoundError>> {
    const sessionKey = terminalSessionKey(key);
    // A start in flight counts as running once it is through, and is then killed.
    const killed = await this.sessionMutex.runExclusive(sessionKey, async () => {
      if (!this.sessionKeys.has(sessionKey) && !(await this.isSurvivor(sessionKey))) return false;
      await this.endSession(sessionKey, 'user');
      return true;
    });
    return killed ? ok(undefined) : notRunning(key);
  }

  async killTmuxSessions(
    input: KillTmuxSessionsInput
  ): Promise<Result<void, TerminalRuntimeError>> {
    if (process.platform === 'win32') return ok(undefined);
    await this.withExecutionContext(async (exec) => {
      const names = new Set<string>();
      for (const identity of input.sessionIdentities) {
        if (input.workspaceLabel) {
          names.add(makeTmuxSessionName(identity, input.workspaceLabel));
        }
        names.add(makeLegacyTmuxSessionName(identity));
      }
      try {
        const discovered = await findTmuxSessionNamesByIdentity(exec, input.sessionIdentities);
        for (const name of discovered.values()) names.add(name);
      } catch (error) {
        this.logger.warn('terminals: failed to discover tmux sessions; using deterministic names', {
          error: String(error),
        });
        for (const { kind, id } of input.sessionIdentities.flatMap(requestedTmuxIdentities)) {
          if (!input.workspaceLabel) break;
          names.add(makeTmuxSessionName(tmuxSessionIdentity(kind, id), input.workspaceLabel));
        }
      }
      for (const name of names) await killTmuxSession(exec, name);
    });
    return ok(undefined);
  }

  dispose(): void {
    this.lifecycle.dispose();
    this.registry.killAll();
    this.logs.clear();
    this.controllers.clear();
    for (const source of this.previewSources.values()) source.dispose();
    this.previewSources.clear();
    void this.sessionsHost.dispose();
    void this.devServersHost.dispose();
  }

  /**
   * Full teardown for close/kill, sweeper deactivation, and workspace
   * deactivation (which arrives per key through `kill`). Process *exit* does
   * NOT come here — exited entries are retained with scrollback until close,
   * restart, or workspace deactivation.
   */
  private killSession(sessionKey: string, cause: DeactivationCause): Promise<void> {
    return this.sessionMutex.runExclusive(sessionKey, () => this.endSession(sessionKey, cause));
  }

  /** The body of `killSession`, for callers that hold the terminal's lock. */
  private async endSession(sessionKey: string, cause: DeactivationCause): Promise<void> {
    await this.killTmuxForSession(sessionKey);
    await this.lifecycle.evict(sessionKey, { cause });
    this.controllers.delete(sessionKey);
    await this.survivors?.delete(sessionKey);
    await this.images?.remove(sessionKey).catch((error: unknown) => {
      this.logger.warn('terminals: could not remove images', { error: String(error) });
    });
  }

  /**
   * Viewers tell takeovers apart by `since`, so each one is newer than the last, even within one
   * millisecond or after the clock was set back.
   */
  private claim(sessionKey: string, viewer: SessionViewer): void {
    const current = this.controllers.get(sessionKey) ?? null;
    const now = current ? Math.max(this.clock.now(), current.since + 1) : this.clock.now();
    this.controllers.set(sessionKey, claimControl(current, viewer, now));
  }

  private async rememberSurvivor(sessionKey: string, input: StartTerminalInput): Promise<void> {
    if (!this.survivors) return;
    const size = this.registry.get(sessionKey)?.size;
    const saved =
      input.spec.tmux && size
        ? await this.survivors.set(sessionKey, { key: input.key, cwd: input.spec.cwd, ...size })
        : await this.survivors.delete(sessionKey);
    if (!saved.success) {
      this.logger.warn('terminals: could not record a shell', { error: saved.error });
    }
  }

  /** A shell from before a restart that `restore` could not reattach, or has not reached yet. */
  private async isSurvivor(sessionKey: string): Promise<boolean> {
    const stored = await this.survivors?.get(sessionKey);
    return Boolean(stored?.success && stored.data);
  }

  private async spawnInteractiveTerminal(
    sessionKey: string,
    key: TerminalKey,
    spec: StartTerminalSpec,
    options: { onlyExisting?: boolean } = {}
  ): Promise<PtySession> {
    const startCount = (this.startCounts.get(sessionKey) ?? 0) + 1;
    this.startCounts.set(sessionKey, startCount);
    this.sessionKeys.set(sessionKey, key);
    this.interactiveConfigs.set(sessionKey, { key, spec });

    const userEnv = await this.loadUserEnv();
    const shellProfile = await this.resolveShellProfile(key, spec.shellIntent, userEnv);
    const env = buildTerminalEnv({
      baseEnv: userEnv,
      shellProfile,
      overrides: spec.env,
      gitCredentials: spec.gitCredentials,
    });
    const query = tmuxQueryFor(key, spec.cwd);
    let tmux: { name: string; identity?: string; historyLimit?: number } | undefined;
    if (spec.tmux && process.platform === 'win32') {
      // Nothing survives there: the runtime never uses tmux on Windows.
      if (options.onlyExisting) throw new ShellGoneError();
      tmux = {
        name: makeTmuxSessionName(query.identity, query.label),
        historyLimit: spec.tmuxHistoryLimit,
      };
    } else if (spec.tmux) {
      const resolvedTmux = await this.withExecutionContext((exec) =>
        resolveTmuxSession(exec, query)
      );
      if (!resolvedTmux) throw new Error('No tmux execution context is available');
      if (options.onlyExisting && !resolvedTmux.exists) {
        if (resolvedTmux.serverState === 'unavailable') throw new Error('tmux is not available');
        throw new ShellGoneError();
      }
      tmux = {
        name: resolvedTmux.name,
        identity: resolvedTmux.writeIdentity ? query.identity : undefined,
        historyLimit: spec.tmuxHistoryLimit,
      };
      this.tmuxSupervisor.recordSpawn(sessionKey, resolvedTmux.serverPid, resolvedTmux.name);
      void this.reportLegacyTmuxSessions();
    }
    const resolved = resolveLocalPtySpawn({
      intent: {
        kind: 'interactive-shell',
        cwd: spec.cwd,
        shellProfile,
        shellSetup: spec.shellSetup,
        tmux,
      },
      platform: process.platform,
      env,
    });

    return await this.registry.create(
      sessionKey,
      {
        invocation: resolved.invocation,
        cwd: resolved.cwd,
        env,
        cols: spec.cols ?? DEFAULT_COLS,
        rows: spec.rows ?? DEFAULT_ROWS,
      },
      {
        output: this.logFor(sessionKey).source,
        onData: (chunk) => {
          this.lifecycle.recordOutput(sessionKey);
          this.previewSourceFor(sessionKey, key).emitData(chunk);
        },
        onExit: (info) => this.handleInteractiveExit(sessionKey, info),
      }
    );
  }

  /**
   * Name, once, any sessions still running on the user's default tmux socket.
   *
   * Ninebrains used to create sessions there. After moving to its own socket those are
   * invisible to the app, which would otherwise look exactly like having lost them. They
   * are still running and still attachable with `tmux attach`, so this reports them and
   * deliberately does not touch them: killing a user's live agents to tidy up a socket
   * migration would destroy the work tmux is here to protect.
   */
  private async reportLegacyTmuxSessions(): Promise<void> {
    if (this.reportedLegacyTmuxSessions) return;
    this.reportedLegacyTmuxSessions = true;
    try {
      const legacy = await this.withExecutionContext((exec) =>
        findLegacyDefaultSocketSessions(exec)
      );
      if (!legacy || legacy.length === 0) return;
      this.logger.warn(
        'terminals: found Ninebrains tmux sessions on the default socket; they are still ' +
          'running but this app now uses its own socket and will not manage them',
        { count: legacy.length, names: legacy.map((session) => session.name) }
      );
    } catch (error) {
      this.logger.debug('terminals: legacy tmux socket probe failed', { error: String(error) });
    }
  }

  private handleInteractiveExit(sessionKey: string, info?: PtyExitInfo): void {
    this.closePreviewSource(sessionKey);
    void this.reportTmuxExit(sessionKey, info);
  }

  /**
   * Say, in the log, whether a tmux-backed terminal was destroyed or simply finished.
   *
   * Best-effort and deliberately non-blocking: the diagnosis costs a `tmux list-sessions`
   * and the exit path must not wait on it or fail because of it. A session the supervisor
   * never recorded, or a tmux it cannot reach, diagnoses as `unknown` and stays silent
   * rather than reporting a crash it cannot evidence.
   */
  private async reportTmuxExit(sessionKey: string, info?: PtyExitInfo): Promise<void> {
    if (!this.interactiveConfigs.get(sessionKey)?.spec.tmux) return;
    try {
      const diagnosis = await this.tmuxSupervisor.diagnose(sessionKey);
      if (isTmuxServerLoss(diagnosis)) {
        // exitCode/signal are the bit that separates "the process ended" from "something
        // killed it". Without them a loss reads the same either way, which is exactly the
        // ambiguity that made the first real occurrence undiagnosable.
        this.logger.warn('terminals: tmux session was destroyed by a server loss', {
          sessionKey,
          diagnosis: diagnosis.kind,
          exitCode: info?.exitCode ?? null,
          signal: info?.signal ?? null,
        });
      }
    } catch (error) {
      this.logger.debug('terminals: tmux exit diagnosis failed', { error: String(error) });
    } finally {
      this.tmuxSupervisor.forget(sessionKey);
    }
  }

  private async resolveShellProfile(
    key: TerminalKey,
    intent: TerminalShellId | undefined,
    userEnv: UserShellEnv
  ): Promise<ResolvedShellProfile | undefined> {
    const shellResolver = await this.shellResolverFor(userEnv);
    if (!intent || !shellResolver) return undefined;
    return await shellResolver.resolveWithSystemFallback({
      intent,
      onFallback: (event) =>
        this.logger.warn('terminals: falling back to system shell', {
          terminalId: key.id,
          shell: event.shell,
          message: event.message,
        }),
    });
  }

  private async killTmuxForSession(sessionKey: string): Promise<void> {
    if (process.platform === 'win32') return;
    const config = this.interactiveConfigs.get(sessionKey);
    let query = config?.spec.tmux ? tmuxQueryFor(config.key, config.spec.cwd) : undefined;
    if (!config && this.survivors) {
      const stored = await this.survivors.get(sessionKey);
      const shell = survivingShellSchema.safeParse(stored.success ? stored.data : undefined);
      if (shell.success) query = tmuxQueryFor(shell.data.key, shell.data.cwd);
    }
    if (!query) return;
    const target = query;
    await this.withExecutionContext(async (exec) => {
      for (const name of await findTmuxSessionNames(exec, target)) {
        await killTmuxSession(exec, name);
      }
    });
  }

  private async shellResolverFor(
    userEnv?: UserShellEnv
  ): Promise<TerminalShellResolver | undefined> {
    if (this.createShellResolver) {
      return this.createShellResolver(userEnv ?? (await this.loadUserEnv()));
    }
    return this.shellResolver;
  }

  private async withExecutionContext<T>(
    operation: (exec: IExecutionContext) => Promise<T>
  ): Promise<T | undefined> {
    if (this.exec) {
      return await operation(this.exec);
    }
    if (!this.createExecutionContext) return;

    const exec = this.createExecutionContext(await this.loadUserEnv());
    try {
      return await operation(exec);
    } finally {
      exec.dispose();
    }
  }

  private logFor(sessionKey: string): OutputLog {
    let log = this.logs.get(sessionKey);
    if (!log) {
      log = { source: new LiveLogSource(), subscribers: 0 };
      this.logs.set(sessionKey, log);
    }
    return log;
  }

  private syncSession(key: string, session: PtySession | null): void {
    this.sessionsList.update((previous) => {
      if (!session) {
        this.closePreviewSource(key);
        const existing = previous[key];
        if (!existing) return previous;
        return {
          ...previous,
          [key]: {
            ...existing,
            status: 'exited',
            exitedAt: existing.exitedAt ?? this.clock.now(),
          },
        };
      }
      const terminalKey = this.sessionKeys.get(key);
      if (!terminalKey) return previous;
      const exit = session.exitStatus ?? undefined;
      const existing = previous[key];
      const activity = this.lifecycle.activity(key);
      const state: TerminalSessionState = {
        key: terminalKey,
        status: session.exited ? 'exited' : 'running',
        startCount: this.startCounts.get(key) ?? existing?.startCount ?? 1,
        tmux: this.interactiveConfigs.get(key)?.spec.tmux,
        pid: session.getPid(),
        ...session.size,
        startedAt: session.startedAt,
        exitedAt: session.exited ? (existing?.exitedAt ?? this.clock.now()) : undefined,
        lastInputAt: activity.lastInputAt ?? existing?.lastInputAt,
        lastOutputAt: activity.lastOutputAt ?? existing?.lastOutputAt,
        exit:
          exit !== undefined
            ? {
                exitCode: exit.exitCode,
                signal: exit.signal,
              }
            : undefined,
        ...(this.sessionControl && { controller: this.controllers.get(key) ?? null }),
      };
      return {
        ...previous,
        [key]: state,
      };
    });
  }

  private syncActivity(sessionKey: string, activity: ActivityFields): void {
    this.sessionsList.update((previous) => {
      const session = previous[sessionKey];
      if (!session) return previous;
      return {
        ...previous,
        [sessionKey]: {
          ...session,
          lastInputAt: activity.lastInputAt ?? session.lastInputAt,
          lastOutputAt: activity.lastOutputAt ?? session.lastOutputAt,
        },
      };
    });
  }

  private lifecycleSnapshot(sessionKey: string): SessionSnapshotJudgment | null {
    const session = peek(this.sessionsList)[sessionKey];
    if (!session || session.status !== 'running') return null;
    return { running: true, busy: false };
  }

  private removeSessionListEntry(sessionKey: string): void {
    this.sessionsList.update((previous) => omitKey(previous, sessionKey));
  }

  private previewSourceFor(sessionKey: string, key: TerminalKey): PreviewOutputSource {
    const existing = this.previewSources.get(sessionKey);
    if (existing) return existing;

    const dataHandlers: Array<(chunk: string) => void> = [];
    const exitHandlers: Array<() => void> = [];
    const stopDetector = wireTerminalUrlDetector({
      pty: {
        onData(handler) {
          dataHandlers.push(handler);
        },
        onExit(handler) {
          exitHandlers.push(handler);
        },
      },
      ...(this.portProbe ? { portProbe: this.portProbe } : {}),
      onDetected: (server) => this.upsertDevServer(sessionKey, key, server),
      onSourceClosed: (event) => {
        if (event.reason === 'local-probe-failed') {
          this.removeDevServer(sessionKey, event.server);
        } else {
          this.pruneDevServersForSession(sessionKey);
        }
      },
    });

    const source: PreviewOutputSource = {
      emitData(chunk) {
        for (const handler of dataHandlers) handler(chunk);
      },
      emitExit() {
        for (const handler of exitHandlers) handler();
      },
      dispose: stopDetector,
    };
    this.previewSources.set(sessionKey, source);
    return source;
  }

  private closePreviewSource(sessionKey: string): void {
    const source = this.previewSources.get(sessionKey);
    if (source) {
      source.emitExit();
      source.dispose();
      this.previewSources.delete(sessionKey);
    }
    this.pruneDevServersForSession(sessionKey);
  }

  private upsertDevServer(sessionKey: string, key: TerminalKey, server: DetectedPreviewUrl): void {
    const id = devServerKeyFor(sessionKey, server);
    const record: TerminalDevServer = {
      key,
      protocol: server.protocol,
      host: server.host,
      port: server.port,
      urlPath: server.urlPath,
      detectedAt: this.clock.now(),
    };
    this.devServersList.update((previous) => ({
      ...previous,
      [id]: record,
    }));
  }

  private removeDevServer(sessionKey: string, server: DetectedPreviewUrl): void {
    const id = devServerKeyFor(sessionKey, server);
    this.devServersList.update((previous) => omitKey(previous, id));
  }

  private pruneDevServersForSession(sessionKey: string): void {
    const prefix = `${sessionKey}:`;
    this.devServersList.update((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([id]) => !id.startsWith(prefix)))
    );
  }
}

function workspaceLabel(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'workspace';
}

/**
 * Names the shell's tmux session by terminal id alone, so it is the same session for every
 * desktop. The alias is the identity written before that, which starts with the host and path.
 */
function tmuxQueryFor(key: TerminalKey, cwd: string): TmuxSessionQuery {
  const terminalId = terminalSessionKey(key).split(':').at(-1) ?? key.id;
  return {
    identity: tmuxSessionIdentity('terminal', terminalId),
    aliases: [`${resourceKeyFromFileRef(key.workspace)}:${key.id}`],
    label: workspaceLabel(cwd),
  };
}

function notRunning(key: TerminalKey): Result<never, TerminalNotFoundError> {
  return err({ type: 'not-found', message: `Terminal session '${key.id}' is not running` });
}

function devServerKeyFor(sessionKey: string, server: DetectedPreviewUrl): string {
  return `${sessionKey}:${server.protocol}:${server.port}`;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}
