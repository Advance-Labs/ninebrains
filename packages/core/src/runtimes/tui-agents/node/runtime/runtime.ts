import { err, ok, type Result, type Serializable } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { LiveLogSource } from '@emdash/wire/live';
import { type LiveSource } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { currentAgentEnvPlatform, mergeAgentEnvLayers } from '#primitives/agent-env/api';
import { applyGitCredentialsToEnv } from '#primitives/git-credentials/api';
import {
  claimControl,
  decideResize,
  type SessionController,
  type SessionImageUploadError,
  type SessionImageUploadResult,
  type SessionViewer,
} from '#primitives/session-control/api';
import type {
  PersistedTuiAgentStartInput,
  TuiAgentStartInput,
  TuiInputError,
  TuiResumeOutcome,
  TuiResumeError,
  TuiSessionControlError,
  TuiSessionState,
  TuiStartOutcome,
  TuiStartError,
  TuiTakeControlInput,
  TuiUsageLimit,
} from '#runtimes/tui-agents/api';
import { persistedTuiAgentStartInputSchema } from '#runtimes/tui-agents/api';
import { TuiHookPipeline } from '#runtimes/tui-agents/node/hooks/hook-pipeline';
import { TuiHookServer } from '#runtimes/tui-agents/node/hooks/hook-server';
import {
  createTuiAgentStatesLiveModel,
  createTuiAgentStatesListModel,
  createTuiSessionsLiveModel,
  createTuiSessionsListModel,
  produceCell,
  type TuiAgentStatesLiveModel,
  type TuiAgentStatesListModel,
  type TuiSessionsLiveModel,
  type TuiSessionsListModel,
} from '#runtimes/tui-agents/node/state/live-models';
import { TuiWorkspaceTrust } from '#runtimes/tui-agents/node/trust/workspace-trust';
import type { AgentCommand, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { AgentHookInstaller } from '#services/agent-plugins/node';
import {
  noopConversationLifecycleReporter,
  type ConversationLifecycleReporter,
} from '#services/conversation-reports/node';
import {
  decodeLegacyTmuxSessionName,
  findTmuxSessionNames,
  killTmuxSession,
  listTmuxSessions,
  logLocalPtySpawnWarnings,
  matchTmuxSessions,
  PtyRegistry,
  resolveLocalPtySpawn,
  resolveTmuxSession,
  TmuxServerSupervisor,
  isTmuxServerLoss,
  tmuxSessionIdentity,
  type PtyExitInfo,
  type PtySession,
  type PtySpawnSpec,
  type TmuxSessionInventoryEntry,
  type TmuxSessionQuery,
} from '#services/pty/api';
import { resolveTerminalShell } from '#services/pty/node';
import type { SessionImageFile } from '#services/session-images/node';
import {
  SESSION_IDLE_MS,
  type ActivityFields,
  type ConversationSessionLifecycle,
  type SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import { TuiAgentStates } from './agent-state';
import { ensureKnowledgeContext } from './ensure-context-file';
import { spillLargePrompt, type PromptSpillResult } from './prompt-spill';
import type { TuiAgentsRuntimeDeps, TuiSessionConfig } from './types';
import { createUsageLimitDetector } from './usage-limit-detector';

const RESUME_FALLBACK_WINDOW_MS = 3_000;
const RESPAWN_DELAY_MS = 500;
const MAX_UNEXPECTED_RESPAWNS = 1;
const BUSY_OUTPUT_WINDOW_MS = 60_000;
// Ninebrains: how long an agent may stay 'working' with no pty output before the status is
// treated as idle. Interactive TUIs repaint (their elapsed-time counter, spinner) roughly once
// a second while working, so this window of total silence reliably means the turn has ended.
// It is the only thing that clears a stale 'working' when a provider's stop signal never
// arrives (a dropped Claude Stop hook), and the idle side of output-driven status for providers
// that have no stop hook at all. Generous enough not to clip a genuinely working agent.
export const AGENT_STATUS_IDLE_MS = 15_000;

type TuiAgentSession = {
  conversationId: string;
  output: LiveLogSource;
  pty: PtySession | null;
  config: TuiSessionConfig | null;
  provider: ResolvedTuiProvider | null;
};

type RetainedOutput = {
  source: LiveLogSource;
  subscribers: number;
};

export class TuiAgentsRuntime {
  private readonly registry: PtyRegistry;
  private readonly launchMutex = new KeyedMutex();
  private readonly sessions = new Map<string, TuiAgentSession>();
  private readonly logs = new Map<string, RetainedOutput>();
  private readonly configs = new Map<string, TuiSessionConfig>();
  private readonly generations = new Map<string, number>();
  readonly sessionsLiveModel: TuiSessionsLiveModel;
  readonly agentStatesLiveModel: TuiAgentStatesLiveModel;
  private readonly sessionsList: TuiSessionsListModel;
  private readonly agentStatesList: TuiAgentStatesListModel;
  private readonly agentStates: TuiAgentStates;
  private readonly hookInstaller: AgentHookInstaller;
  private readonly hookServer: TuiHookServer;
  /**
   * Attributes a tmux-backed agent pty's exit to the tmux server's own lifecycle, so a
   * session destroyed by a server death is distinguishable from an agent that finished.
   */
  private readonly tmuxSupervisor: TmuxServerSupervisor;
  private readonly hookPipeline: TuiHookPipeline;
  private readonly workspaceTrust: TuiWorkspaceTrust;
  private readonly clock: Clock;
  private readonly lifecycle: ConversationSessionLifecycle;
  private tmuxSessions: readonly TmuxSessionInventoryEntry[] = [];
  // Ninebrains: per-conversation output-silence timer; fires resetIdleIfWorking (see onData
  // and AGENT_STATUS_IDLE_MS). Keyed by conversationId; replaced on each output chunk.
  private readonly statusIdleTimers = new Map<string, TimerHandle>();
  private readonly unexpectedRespawns = new Map<string, number>();
  private readonly promptSpills = new Map<string, PromptSpillResult>();
  /**
   * The provider's usage-limit notice per conversation. Held here, not in the sessions
   * cell, because every output chunk rewrites that cell whole; `syncSessionState` merges it.
   */
  private readonly usageLimits = new Map<string, TuiUsageLimit>();
  /** Who owns each session's size and keyboard. Outlives the process, so a respawn keeps it. */
  private readonly controllers = new Map<string, SessionController>();
  /**
   * The session's tmux side can outlive the pty client; output inside tmux is
   * invisible to the activity tracker, so `busy` keeps such sessions alive for
   * the same window the idle policy grants tracker output.
   */
  private readonly tmuxKeepAliveMs: number;
  private readonly reports: ConversationLifecycleReporter;

  constructor(private readonly deps: TuiAgentsRuntimeDeps) {
    this.reports = deps.conversationReports ?? noopConversationLifecycleReporter;
    this.registry = new PtyRegistry(deps.spawner);
    this.clock = deps.clock ?? systemClock;
    this.sessionsLiveModel = createTuiSessionsLiveModel();
    this.agentStatesLiveModel = createTuiAgentStatesLiveModel();
    this.sessionsList = createTuiSessionsListModel(this.sessionsLiveModel);
    this.agentStatesList = createTuiAgentStatesListModel(this.agentStatesLiveModel);
    this.agentStates = new TuiAgentStates(
      this.sessionsList,
      this.agentStatesList,
      () => this.clock.now(),
      (conversationId, providerSessionId) => {
        this.lifecycle.saveIntent(conversationId);
        // Hook-driven session-id capture reports through the same surface as ACP rebinds.
        this.lifecycle.providerSessionId(conversationId, { conversationId, providerSessionId });
      },
      (conversationId) => {
        this.lifecycle.saveIntent(conversationId);
      }
    );
    this.hookInstaller = new AgentHookInstaller({ agentHost: deps.agentHost, logger: deps.logger });
    this.workspaceTrust = new TuiWorkspaceTrust({
      agentHost: deps.agentHost,
      logger: deps.logger,
    });
    this.hookPipeline = new TuiHookPipeline({
      getConversationConfig: (conversationId) => {
        const config = this.configs.get(conversationId);
        if (!config) return null;
        return {
          conversationId,
          providerId: config.input.providerId,
        };
      },
      getProvider: (providerId) => this.deps.agentHost.resolveTuiProvider(providerId),
      applyCanonicalEvent: (conversationId, providerId, event) =>
        this.agentStates.applyCanonicalEvent(conversationId, providerId, event),
      logger: deps.logger,
    });
    this.hookServer = new TuiHookServer(
      (raw) => this.hookPipeline.handle(raw),
      deps.logger,
      deps.hookEndpoints
    );
    this.tmuxSupervisor = new TmuxServerSupervisor({
      exec: (operation) => operation(deps.exec),
      // These are the sessions tmux exists to protect — they are meant to outlive the app
      // itself — so a server dying underneath them is the loudest thing this runtime can
      // discover. warn keeps it in the desktop file log the user can send back.
      onServerChange: (change) =>
        deps.logger.warn('tui-agents: tmux server changed underneath live agent sessions', {
          change: change.type,
          ...('previousServerPid' in change ? { previousServerPid: change.previousServerPid } : {}),
          ...('serverPid' in change ? { serverPid: change.serverPid } : {}),
          ...('lostSessions' in change ? { lostSessions: change.lostSessions.length } : {}),
        }),
    });
    const sessionPolicy = deps.lifecycle?.session ?? { kind: 'always' as const };
    this.tmuxKeepAliveMs =
      sessionPolicy.kind === 'idle-after' ? sessionPolicy.outputMs : SESSION_IDLE_MS;
    this.lifecycle = createSessionLifecycle<PersistedTuiAgentStartInput, void>({
      name: 'TuiAgentsRuntime',
      logger: deps.logger,
      clock: this.clock,
      idlePolicy: sessionPolicy,
      sweepIntervalMs: deps.lifecycle?.sweepIntervalMs,
      beforeSweep: async () => {
        if (sessionPolicy.kind === 'always') return;
        if ((this.deps.platform ?? process.platform) === 'win32') {
          this.tmuxSessions = [];
          return;
        }
        // Skip the tmux subprocess entirely when nothing is tracked; the sweep
        // below iterates the same (empty) config set.
        if (this.configs.size === 0) {
          this.tmuxSessions = [];
          return;
        }
        this.tmuxSessions = await listTmuxSessions(this.deps.exec);
      },
      entries: () => this.configs.keys(),
      snapshot: (conversationId, activity) => this.lifecycleSnapshot(conversationId, activity),
      syncListEntry: (conversationId, activity) =>
        this.syncSessionActivity(conversationId, activity),
      deactivate: async (conversationId, cause) => {
        await this.deactivateSession(conversationId, cause);
      },
      evictSteps: [
        {
          name: 'generation',
          run: (key) => {
            // Deleting (not bumping) both cancels in-flight spawns and clears the key.
            this.generations.delete(key);
          },
        },
        {
          name: 'unexpected-respawns',
          run: (key) => {
            this.unexpectedRespawns.delete(key);
          },
        },
        { name: 'tmux-session', run: (key) => this.killTmuxForConfig(this.configs.get(key)) },
        {
          name: 'pty-registry',
          run: (key) => {
            this.registry.dispose(key);
          },
        },
        {
          name: 'prompt-spill',
          run: (key) => this.cleanupPromptSpill(key),
        },
        {
          name: 'config',
          run: (key) => {
            this.configs.delete(key);
          },
        },
        {
          name: 'usage-limit',
          run: (key) => {
            this.usageLimits.delete(key);
          },
        },
        {
          name: 'controller',
          run: (key) => {
            this.controllers.delete(key);
          },
        },
        { name: 'images', run: (key) => this.deps.images?.remove(key) },
        {
          name: 'log',
          run: (key) => {
            const log = this.logs.get(key);
            log?.source.reseed();
            // Keep the source identity while clients observe it. A replacement
            // process must publish to those same subscriptions.
            if (!log?.subscribers) this.logs.delete(key);
          },
        },
        {
          name: 'retained-session',
          run: (key) => {
            this.sessions.delete(key);
          },
        },
        {
          name: 'sessions-list-entry',
          run: (key) => {
            produceCell(this.sessionsList.states.list, (draft) => {
              delete draft[key];
            });
          },
        },
        {
          name: 'agent-state',
          run: (key) => {
            this.clearStatusIdleTimer(key);
            this.agentStates.clear(key);
          },
        },
      ],
      conversation: {
        intents: deps.intents,
        reports: deps.conversationReports,
        activePayload: (conversationId) => {
          const config = this.configs.get(conversationId);
          if (!config) return null;
          const { initialPrompt: _initialPrompt, viewer: _viewer, ...persisted } = config.input;
          const sessionId = this.currentProviderSessionId(conversationId, config.input.sessionId);
          const lastAgentState = this.agentStates.current(conversationId);
          return {
            payload: {
              ...persisted,
              ...this.currentSize(config.input),
              sessionId,
              lastAgentState,
            } as unknown as Serializable,
            sessionId,
          };
        },
        reconcile: {
          precheck: async () => {
            if ((this.deps.platform ?? process.platform) === 'win32') {
              this.tmuxSessions = [];
              return { ctx: undefined };
            }
            try {
              // The prefetch doubles as the gate's liveness table; a listing
              // failure vetoes the whole run (intents stay untouched).
              this.tmuxSessions = await listTmuxSessions(this.deps.exec);
              return { ctx: undefined };
            } catch (error) {
              return { veto: true as const, error };
            }
          },
          parse: (intent) => {
            const parsed = persistedTuiAgentStartInputSchema.safeParse(intent.payload);
            if (!parsed.success) return { suspend: 'reconcile-failed' };
            if (parsed.data.lastAgentState) {
              this.agentStates.restore(parsed.data.lastAgentState);
            }
            return { input: this.normalizePersistedInput(parsed.data) };
          },
          gate: (input) => {
            if (tmuxActivityForInput(this.tmuxSessions, input) === undefined) {
              return { suspend: 'process-lost' };
            }
            return { ok: true as const };
          },
          resume: (input) => this.resumeSession(input),
        },
      },
    });
  }

  async startSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiStartOutcome }, TuiStartError>> {
    input = this.normalizePlatformInput(input);
    const provider = this.resolveProvider(input.providerId);
    if (!provider.success) return err(provider.error);

    return this.launchMutex.runExclusive(input.conversationId, async () => {
      const active = this.sessions.get(input.conversationId);
      if (active?.pty) return ok({ outcome: 'attached' });

      const preparedInput = await this.preparePromptInput(input);
      const config: TuiSessionConfig = { input: preparedInput, intent: 'fresh' };
      this.configs.set(input.conversationId, config);
      this.lifecycle.recordInput(input.conversationId);
      this.unexpectedRespawns.delete(input.conversationId);

      const generation = this.bumpGeneration(input.conversationId);
      const result = await this.spawnForViewer(config, generation);
      if (!result.success) {
        await this.cleanupPromptSpill(input.conversationId);
        return result;
      }

      return ok({ outcome: 'started' });
    });
  }

  async resumeSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiResumeOutcome }, TuiResumeError>> {
    input = this.normalizePlatformInput(input);
    const provider = this.resolveProvider(input.providerId);
    if (!provider.success) return err(provider.error);

    return this.launchMutex.runExclusive(input.conversationId, async () => {
      const active = this.sessions.get(input.conversationId);
      if (active?.pty) return ok({ outcome: 'attached' });

      const intent = input.sessionId ? 'resume' : 'fresh';
      const preparedInput = intent === 'fresh' ? await this.preparePromptInput(input) : input;
      const config: TuiSessionConfig = {
        input: preparedInput,
        intent,
        ...(input.sessionId ? {} : { resumeFallback: true }),
      };
      this.configs.set(input.conversationId, config);
      this.lifecycle.recordInput(input.conversationId);
      this.unexpectedRespawns.delete(input.conversationId);
      this.setResumeState(input.conversationId, {
        requested: true,
        outcome: input.sessionId ? 'pending' : 'fresh-fallback',
        reason: input.sessionId ? undefined : 'missing-provider-session-id',
      });

      const generation = this.bumpGeneration(input.conversationId);
      const result = await this.spawnForViewer(config, generation);
      if (!result.success) {
        await this.cleanupPromptSpill(input.conversationId);
        return result;
      }

      return ok({ outcome: input.sessionId ? 'resumed' : 'fresh-fallback' });
    });
  }

  async stopSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    this.bumpGeneration(conversationId);
    const config = this.configs.get(conversationId);
    if (config) this.configs.set(conversationId, { ...config, intent: 'stopped' });
    this.unexpectedRespawns.delete(conversationId);
    void this.killTmuxForConfig(config);
    this.registry.dispose(conversationId);
    const active = this.sessions.get(conversationId);
    if (active) active.pty = null;
    this.markExited(conversationId, null);
    this.clearStatusIdleTimer(conversationId);
    this.agentStates.resetToIdle(conversationId);
    // Suspend-but-retain: scrollback, config tombstone, and list entry survive;
    // the stopped config keeps the key sweep-inert (snapshot returns null).
    this.lifecycle.end(conversationId, 'user');
    await this.cleanupPromptSpill(conversationId);
    return ok(undefined);
  }

  async deleteSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    await this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  async deactivateSession(
    conversationId: string,
    cause: string
  ): Promise<Result<void, TuiSessionControlError>> {
    const config = this.configs.get(conversationId);
    if (!config || config.intent === 'stopped') return ok(undefined);
    await this.lifecycle.evict(conversationId, { cause, intent: 'suspend' });
    return ok(undefined);
  }

  async killSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    await this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  sendInput(conversationId: string, data: string): Result<void, TuiInputError> {
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    active.pty.write(data);
    this.lifecycle.recordInput(conversationId);
    this.agentStates.markInputSubmitted(conversationId, active.provider, data);
    return ok(undefined);
  }

  resize(
    conversationId: string,
    cols: number,
    rows: number,
    viewer?: SessionViewer
  ): Result<void, TuiInputError> {
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    if (this.deps.sessionControl) {
      const decision = decideResize(
        this.controllers.get(conversationId) ?? null,
        viewer,
        this.clock.now()
      );
      if (!decision) return ok(undefined);
      if (decision.controller) this.controllers.set(conversationId, decision.controller);
    }
    this.applySize(conversationId, active.pty, cols, rows);
    return ok(undefined);
  }

  takeControl(input: TuiTakeControlInput): Result<void, TuiInputError> {
    const { conversationId, viewer, cols, rows } = input;
    if (!this.deps.sessionControl) {
      return err({
        type: 'runtime-unavailable',
        message: 'Session control is not available on this host',
      });
    }
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    this.claim(conversationId, viewer);
    this.applySize(conversationId, active.pty, cols, rows);
    return ok(undefined);
  }

  async uploadImage(
    conversationId: string,
    file: SessionImageFile
  ): Promise<Result<SessionImageUploadResult, SessionImageUploadError>> {
    const { images } = this.deps;
    if (!images) {
      return err({
        type: 'upload-unavailable',
        message: 'Image upload is not available on this host',
      });
    }
    const notFound = err({
      type: 'not-found' as const,
      message: `Agent session '${conversationId}' is not running`,
    });
    if (!this.sessions.get(conversationId)?.pty) return notFound;
    const stored = await images.put(conversationId, file);
    if (!this.configs.has(conversationId)) {
      // Deleted while the upload ran: its cleanup has already been and gone.
      await images.remove(conversationId);
      return notFound;
    }
    return stored;
  }

  outputLog(key: { conversationId: string }): LiveSource {
    return {
      snapshot: async () => this.outputFor(key.conversationId).source.snapshot(),
      subscribe: (cb) => {
        const log = this.outputFor(key.conversationId);
        log.subscribers++;
        this.lifecycle.attach(key.conversationId);
        const unsubscribe = log.source.subscribe(cb);
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          this.lifecycle.detach(key.conversationId);
          unsubscribe();
          log.subscribers--;
          if (
            !log.subscribers &&
            !this.sessions.has(key.conversationId) &&
            this.logs.get(key.conversationId) === log
          ) {
            this.logs.delete(key.conversationId);
          }
        };
      },
    };
  }

  async reconcile(): Promise<void> {
    if (this.deps.hookEndpoints) {
      // Agents from before the restart are reporting already, so do not wait for a first spawn.
      await this.hookServer.ensureStarted().catch((error: unknown) => {
        this.deps.logger.warn('TuiAgentsRuntime: could not reopen the hook endpoint', {
          error: String(error),
        });
      });
    }
    await this.lifecycle.reconcile();
    await this.cleanUpImages();
  }

  /** Drops images of conversations that were deleted, or never recorded, before a restart. */
  private async cleanUpImages(): Promise<void> {
    if (!this.deps.images) return;
    const intents = await this.deps.intents.list();
    if (!intents.success) return;
    const known = intents.data.map((intent) => intent.conversationId);
    await this.deps.images
      .retain(() => [...known, ...this.configs.keys()])
      .catch((error: unknown) => {
        this.deps.logger.warn('TuiAgentsRuntime: could not clean up images', {
          error: String(error),
        });
      });
  }

  async dispose(): Promise<void> {
    this.lifecycle.dispose();
    for (const timer of this.statusIdleTimers.values()) timer.dispose();
    this.statusIdleTimers.clear();
    for (const conversationId of this.sessions.keys()) {
      this.bumpGeneration(conversationId);
    }
    this.registry.killAll();
    this.hookServer.stop();
    await Promise.all([...this.promptSpills.keys()].map((key) => this.cleanupPromptSpill(key)));
    this.sessions.clear();
    this.logs.clear();
    this.configs.clear();
    this.usageLimits.clear();
    this.controllers.clear();
  }

  // Ninebrains: (re)start the output-silence timer for a conversation. Each output chunk pushes
  // the deadline out; when output finally stops for AGENT_STATUS_IDLE_MS the callback clears a
  // still-'working' status. unref so a pending timer never keeps the worker process alive.
  private armStatusIdleTimer(conversationId: string): void {
    this.statusIdleTimers.get(conversationId)?.dispose();
    this.statusIdleTimers.set(
      conversationId,
      this.clock.schedule(
        AGENT_STATUS_IDLE_MS,
        () => {
          this.statusIdleTimers.delete(conversationId);
          this.agentStates.resetIdleIfWorking(conversationId);
        },
        { unref: true }
      )
    );
  }

  private clearStatusIdleTimer(conversationId: string): void {
    this.statusIdleTimers.get(conversationId)?.dispose();
    this.statusIdleTimers.delete(conversationId);
  }

  /**
   * Viewers tell takeovers apart by `since`, so each one is newer than the last, even within one
   * millisecond or after the clock was set back.
   */
  private claim(conversationId: string, viewer: SessionViewer): void {
    const current = this.controllers.get(conversationId) ?? null;
    const now = current ? Math.max(this.clock.now(), current.since + 1) : this.clock.now();
    this.controllers.set(conversationId, claimControl(current, viewer, now));
  }

  /**
   * Spawns for an explicit start or resume. The viewer who asked takes control, and an automatic
   * respawn, which comes through `launchCurrentConfig` instead, leaves control where it is.
   */
  private async spawnForViewer(
    config: TuiSessionConfig,
    generation: number
  ): Promise<Result<void, TuiStartError>> {
    const { conversationId, viewer } = config.input;
    const previous = this.controllers.get(conversationId) ?? null;
    if (this.deps.sessionControl && viewer) {
      this.claim(conversationId, viewer);
    }
    const result = await this.spawnInto(this.sessionFor(conversationId), config, generation);
    if (!result.success && viewer) {
      if (previous) this.controllers.set(conversationId, previous);
      else this.controllers.delete(conversationId);
      this.publishController(conversationId);
    }
    return result;
  }

  private async spawnInto(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number
  ): Promise<Result<void, TuiStartError>> {
    const providerResult = this.resolveProvider(config.input.providerId);
    if (!providerResult.success) return err(providerResult.error);

    const provider = providerResult.data;
    const isResuming = config.intent === 'resume';

    // Best-effort context mirror: providers that read knowledge.md/AGENTS.md (e.g.
    // freebuff, codebuff) get the repo's CLAUDE.md context seeded on first launch.
    // Runs before the command is built so the file exists when the CLI starts.
    if (config.input.cwd) {
      try {
        const result = await ensureKnowledgeContext({
          providerId: config.input.providerId,
          workspacePath: config.input.cwd,
        });
        if (result === 'written') {
          this.deps.logger.debug('Seeded knowledge.md context file', {
            conversationId: config.input.conversationId,
            providerId: config.input.providerId,
            workspacePath: config.input.cwd,
          });
        }
      } catch (error) {
        this.deps.logger.debug('Failed to seed knowledge.md context file', {
          conversationId: config.input.conversationId,
          providerId: config.input.providerId,
          error: String(error),
        });
      }
    }
    const resumeState =
      isResuming ||
      this.currentResumeState(config.input.conversationId)?.outcome === 'fresh-fallback'
        ? (this.currentResumeState(config.input.conversationId) ?? {
            requested: true,
            outcome: 'pending' as const,
          })
        : null;
    const startedAt = this.clock.now();
    session.config = config;
    session.provider = provider;
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'starting',
      cols: config.input.cols,
      rows: config.input.rows,
      resume: resumeState,
      startedAt,
    });

    const commandResult = await this.deps.agentHost.buildPromptCommand(config.input.providerId, {
      extraArgs: config.input.extraArgs,
      autoApprove: config.input.autoApprove ?? false,
      initialPrompt: isResuming ? undefined : config.input.initialPrompt,
      sessionId: config.input.conversationId,
      providerSessionId: config.input.sessionId ?? undefined,
      isResuming,
      model: config.input.model ?? '',
    });
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    if (!commandResult.success) {
      const message = JSON.stringify(commandResult.error);
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({ type: 'spawn-failed', conversationId: config.input.conversationId, message });
    }
    const command = commandResult.data;
    if (config.input.trustWorkspace === true) {
      await this.workspaceTrust.ensureTrusted({
        providerId: config.input.providerId,
        workspacePath: config.input.cwd,
      });
    }
    const hookEnv = await this.prepareHookEnv(config.input, provider);
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }

    // Git-credential behavior is applied last through the blessed construction (spec:
    // github-git-settings §4) so a "none" scrub wins over provider and hook env.
    const env = applyGitCredentialsToEnv(
      mergeAgentEnvLayers(
        currentAgentEnvPlatform(this.deps.platform),
        {
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'emdash',
        },
        command.env,
        config.input.providerVars ?? {},
        hookEnv
      ),
      config.input.gitCredentials
    );
    const spawnSpec = await this.spawnSpec(command, config.input, env);
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    const usageLimitDetector = createUsageLimitDetector(config.input.providerId, () =>
      this.clock.now()
    );
    let pty: PtySession;
    try {
      pty = await this.registry.create(
        config.input.conversationId,
        {
          invocation: spawnSpec.invocation,
          cwd: config.input.cwd,
          env,
          cols: config.input.cols,
          rows: config.input.rows,
        },
        {
          output: session.output,
          onProcess: () => {
            // Reset only after spawn succeeds, before new output is observed.
            // Reattaching a surviving process never enters spawnInto.
            if (this.isCurrentGeneration(config.input.conversationId, generation)) {
              session.output.reseed();
              // A new process has its own quota state; the old notice no longer applies.
              this.usageLimits.delete(config.input.conversationId);
            }
          },
          onData: (chunk) => {
            this.lifecycle.recordOutput(config.input.conversationId);
            if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
            // Ninebrains: output is the ground truth that the agent is doing something. Mark
            // 'working' (no-op for providers whose start hook already owns that), and (re)arm
            // the silence timer that returns the status to idle when output stops.
            this.agentStates.markOutputActivity(
              config.input.conversationId,
              config.input.providerId,
              session.provider
            );
            this.armStatusIdleTimer(config.input.conversationId);
            // PtySession calls onStateChange right after onData, which publishes this.
            const usageLimit = usageLimitDetector.push(chunk);
            if (usageLimit) this.usageLimits.set(config.input.conversationId, usageLimit);
          },
          onExit: (info) => {
            if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
            if (session.pty === pty) session.pty = null;
            if (isResuming && this.clock.now() - startedAt <= RESUME_FALLBACK_WINDOW_MS) {
              this.setResumeState(config.input.conversationId, {
                requested: true,
                outcome: 'fresh-fallback',
                reason: 'resume-process-exited-early',
              });
              const nextConfig: TuiSessionConfig = {
                input: config.input,
                intent: 'fresh',
                resumeFallback: true,
              };
              this.configs.set(config.input.conversationId, nextConfig);
              void this.launchCurrentConfig(config.input.conversationId);
              return;
            }
            if (config.input.tmux) {
              const { identity } = tmuxQueryFor(config.input, config.input.tmux);
              void this.reportTmuxExit(identity, info);
            }
            this.markExited(config.input.conversationId, info);
            this.clearStatusIdleTimer(config.input.conversationId);
            this.agentStates.resetToIdle(config.input.conversationId);
            if (this.maybeRespawnAfterUnexpectedExit(session, config, generation, info)) {
              // The respawn will report sessionStarted again; the active intent
              // stays live so a crash mid-respawn still reconciles.
              this.reports.sessionEnded(config.input.conversationId);
            } else {
              void this.cleanupPromptSpill(config.input.conversationId);
              this.lifecycle.end(config.input.conversationId, 'process-exited');
            }
          },
          onStateChange: () => {
            if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
            this.syncSessionState({
              conversationId: config.input.conversationId,
              providerId: config.input.providerId,
              cwd: config.input.cwd,
              sessionId: this.currentProviderSessionId(
                config.input.conversationId,
                config.input.sessionId
              ),
              status: pty.exited ? 'exited' : 'running',
              pid: pty.getPid(),
              ...pty.size,
              resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
              startedAt,
              exit: pty.exitStatus
                ? { exitCode: pty.exitStatus.exitCode, signal: pty.exitStatus.signal ?? undefined }
                : undefined,
            });
          },
        }
      );
    } catch (error) {
      const message = String(error);
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({ type: 'spawn-failed', conversationId: config.input.conversationId, message });
    }

    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      pty.kill();
      return this.cancelledSpawn(config.input.conversationId);
    }

    session.pty = pty;
    // Lifecycle report (spec §7.4): a resume spawn is optimistically 'loaded' (the CLI owns
    // replay; early exit triggers the fresh-fallback respawn below, which reports
    // 'replaced-by-new'); a fresh-fallback respawn means history was not restored; a plain
    // fresh start is not a resume attempt at all. `started` also persists the active intent.
    this.lifecycle.started(config.input.conversationId, {
      conversationId: config.input.conversationId,
      // A resume attempt (re)asserts the handle it spawned with. A fresh spawn's
      // provider-native id is unknown until hook capture, but the caller may declare an
      // emdash-chosen resume handle up front (spec §3.1) — report it so the index holds
      // the handle the session will actually resume by.
      providerSessionId: isResuming
        ? (config.input.sessionId ?? null)
        : (config.input.chosenSessionId ?? null),
      resumeOutcome: isResuming ? 'loaded' : config.resumeFallback ? 'replaced-by-new' : null,
    });
    if (!isResuming) {
      this.agentStates.markInitialPromptSubmitted(
        config.input.conversationId,
        config.input.providerId,
        provider,
        config.input.initialPrompt
      );
    }
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: this.currentProviderSessionId(config.input.conversationId, config.input.sessionId),
      status: 'running',
      pid: pty.getPid(),
      ...pty.size,
      resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
      startedAt,
    });
    return ok(undefined);
  }
  private createRetainedSession(conversationId: string): TuiAgentSession {
    return {
      conversationId,
      output: this.outputFor(conversationId).source,
      pty: null,
      config: null,
      provider: null,
    };
  }

  private async preparePromptInput(input: TuiAgentStartInput): Promise<TuiAgentStartInput> {
    if (!input.initialPrompt) return input;
    await this.cleanupPromptSpill(input.conversationId);
    const spill = await (
      this.deps.spillPrompt ??
      ((prompt) =>
        spillLargePrompt(prompt, {
          onError: (error, promptLength) =>
            this.deps.logger.warn('Failed to spill large TUI prompt; passing it inline', {
              conversationId: input.conversationId,
              promptLength,
              error: String(error),
            }),
        }))
    )(input.initialPrompt);
    if (spill.spilled) this.promptSpills.set(input.conversationId, spill);
    return spill.prompt === input.initialPrompt ? input : { ...input, initialPrompt: spill.prompt };
  }

  private async cleanupPromptSpill(conversationId: string): Promise<void> {
    const spill = this.promptSpills.get(conversationId);
    if (!spill) return;
    this.promptSpills.delete(conversationId);
    try {
      await spill.cleanup();
    } catch (error) {
      this.deps.logger.warn('Failed to remove TUI prompt file', {
        conversationId,
        error: String(error),
      });
    }
  }

  private sessionFor(conversationId: string): TuiAgentSession {
    let session = this.sessions.get(conversationId);
    if (!session) {
      session = this.createRetainedSession(conversationId);
      this.sessions.set(conversationId, session);
    }
    return session;
  }

  private bumpGeneration(conversationId: string): number {
    const next = (this.generations.get(conversationId) ?? 0) + 1;
    this.generations.set(conversationId, next);
    return next;
  }

  private isCurrentGeneration(conversationId: string, generation: number): boolean {
    return this.generations.get(conversationId) === generation;
  }

  private cancelledSpawn(conversationId: string): Result<void, TuiStartError> {
    return err({
      type: 'spawn-failed',
      conversationId,
      message: 'Launch was cancelled by a newer session operation',
    });
  }

  private markSpawnFailed(
    config: TuiSessionConfig,
    resume: TuiSessionState['resume'],
    startedAt: number,
    message: string
  ): void {
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'exited',
      cols: config.input.cols,
      rows: config.input.rows,
      resume,
      startedAt,
      exit: { exitCode: null, signal: 'spawn-failed' },
    });
    this.deps.logger.warn('TuiAgentsRuntime: failed to spawn session', {
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      message,
    });
  }

  private async launchCurrentConfig(conversationId: string): Promise<void> {
    await this.launchMutex.runExclusive(conversationId, async () => {
      const session = this.sessions.get(conversationId);
      const stored = this.configs.get(conversationId);
      if (!session || session.pty || !stored || stored.intent === 'stopped') return;
      // Viewers stay attached across a respawn and will not resize again, so start at their size.
      const config = {
        ...stored,
        input: { ...stored.input, ...this.currentSize(stored.input) },
      };
      this.configs.set(conversationId, config);

      const generation = this.bumpGeneration(conversationId);
      const result = await this.spawnInto(session, config, generation);
      if (result.success) return;

      await this.cleanupPromptSpill(conversationId);
      this.lifecycle.end(conversationId, 'spawn-failed');
      this.deps.logger.warn('TuiAgentsRuntime: respawn/fallback failed', {
        conversationId,
        error: result.error,
      });
    });
  }

  private outputFor(conversationId: string): RetainedOutput {
    let log = this.logs.get(conversationId);
    if (!log) {
      log = { source: new LiveLogSource(this.deps.log), subscribers: 0 };
      this.logs.set(conversationId, log);
    }
    return log;
  }

  private resolveProvider(providerId: string): Result<ResolvedTuiProvider, TuiStartError> {
    const provider = this.deps.agentHost.resolveTuiProvider(providerId);
    if (provider) return ok(provider);
    return this.deps.agentHost.get(providerId)
      ? err({ type: 'no-command', providerId })
      : err({ type: 'unknown-provider', providerId });
  }

  private async prepareHookEnv(
    input: TuiAgentStartInput,
    provider: ResolvedTuiProvider
  ): Promise<Record<string, string>> {
    if (provider.hooks.kind === 'none') return {};

    const hooksAvailable = await this.hookInstaller.ensureHooksInstalled({
      providerId: input.providerId,
      workspacePath: input.cwd,
      env: input.providerVars,
    });
    if (!hooksAvailable) {
      this.deps.logger.warn(
        'TuiAgentsRuntime: hook installation unavailable; continuing with hook endpoint',
        {
          conversationId: input.conversationId,
          providerId: input.providerId,
        }
      );
    }

    let hook;
    try {
      hook = await this.hookServer.ensureStarted();
    } catch (error) {
      this.deps.logger.warn('TuiAgentsRuntime: hook server unavailable; spawning without hooks', {
        conversationId: input.conversationId,
        providerId: input.providerId,
        error: String(error),
      });
      return {};
    }

    return {
      EMDASH_HOOK_PORT: String(hook.port),
      EMDASH_PTY_ID: input.conversationId,
      EMDASH_HOOK_NONCE: hook.token,
      EMDASH_HOOK_TOKEN: hook.token,
    };
  }

  private syncSessionState(state: TuiSessionState): void {
    const activity = this.lifecycle.activity(state.conversationId);
    const next: TuiSessionState = { ...state };
    const usageLimit = this.usageLimits.get(state.conversationId);
    if (usageLimit) {
      next.usageLimit = usageLimit;
    }
    if (this.deps.sessionControl) {
      next.controller = this.controllers.get(state.conversationId) ?? null;
    }
    if (activity.lastInputAt !== null) {
      next.lastInputAt = activity.lastInputAt;
    }
    if (activity.lastOutputAt !== null) {
      next.lastOutputAt = activity.lastOutputAt;
    }
    produceCell(this.sessionsList.states.list, (draft) => {
      draft[state.conversationId] = next;
    });
  }

  private syncSessionActivity(conversationId: string, activity: ActivityFields): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      if (activity.lastInputAt !== null) current.lastInputAt = activity.lastInputAt;
      if (activity.lastOutputAt !== null) current.lastOutputAt = activity.lastOutputAt;
    });
  }

  private lifecycleSnapshot(
    conversationId: string,
    activity: ActivityFields
  ): SessionSnapshotJudgment | null {
    const config = this.configs.get(conversationId);
    if (!config || config.intent === 'stopped') return null;
    const state = peek(this.sessionsList.states.list)[conversationId];
    const now = this.clock.now();
    const tmuxLastOutputAt = tmuxActivityForInput(this.tmuxSessions, config.input);
    const lastOutputAt = maxNullable(activity.lastOutputAt, tmuxLastOutputAt);
    // Interactive busy window, plus tmux-side liveness: recent output inside the
    // tmux session must keep the key alive exactly as long as the idle policy's
    // output window would (it previously enriched the policy's lastOutputAt).
    const busy =
      (lastOutputAt !== null && now - lastOutputAt < BUSY_OUTPUT_WINDOW_MS) ||
      (tmuxLastOutputAt !== undefined && now - tmuxLastOutputAt < this.tmuxKeepAliveMs);
    return { running: state?.status === 'running', busy };
  }

  private setResumeState(
    conversationId: string,
    resume: NonNullable<TuiSessionState['resume']>
  ): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (current) {
        current.resume = resume;
        return;
      }
      const config = this.configs.get(conversationId);
      if (!config) return;
      draft[conversationId] = {
        conversationId,
        providerId: config.input.providerId,
        cwd: config.input.cwd,
        sessionId: config.input.sessionId,
        status: 'exited',
        cols: config.input.cols,
        rows: config.input.rows,
        resume,
        startedAt: this.clock.now(),
        ...(this.deps.sessionControl && {
          controller: this.controllers.get(conversationId) ?? null,
        }),
      };
    });
  }

  private markExited(conversationId: string, info: PtyExitInfo | null): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.status = 'exited';
      current.exit = info
        ? { exitCode: info.exitCode, signal: info.signal ?? undefined }
        : undefined;
    });
  }

  /** Resizes the process and publishes its size and controller together. */
  private applySize(conversationId: string, pty: PtySession, cols: number, rows: number): void {
    pty.resize(cols, rows);
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.cols = pty.size.cols;
      current.rows = pty.size.rows;
      if (this.deps.sessionControl) {
        current.controller = this.controllers.get(conversationId) ?? null;
      }
    });
  }

  private publishController(conversationId: string): void {
    if (!this.deps.sessionControl) return;
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (current) current.controller = this.controllers.get(conversationId) ?? null;
    });
  }

  /** The size viewers last saw, which can differ from the size the session was started with. */
  private currentSize(input: TuiAgentStartInput): { cols: number; rows: number } {
    const { cols, rows } = peek(this.sessionsList.states.list)[input.conversationId] ?? input;
    return { cols, rows };
  }

  private currentProviderSessionId(conversationId: string, fallback: string | null): string | null {
    return peek(this.sessionsList.states.list)[conversationId]?.sessionId ?? fallback;
  }

  private currentResumeState(conversationId: string): TuiSessionState['resume'] {
    return peek(this.sessionsList.states.list)[conversationId]?.resume ?? null;
  }

  private async spawnSpec(
    command: AgentCommand,
    input: TuiAgentStartInput,
    env: Record<string, string>
  ): Promise<Pick<PtySpawnSpec, 'invocation'>> {
    const platform = this.deps.platform ?? process.platform;
    const shellProfile = await resolveTerminalShell({
      intent: 'system',
      platform,
      env: await this.deps.env(),
    });
    let tmux: { name: string; identity?: string; historyLimit?: number } | undefined;
    if (input.tmux) {
      const query = tmuxQueryFor(input, input.tmux);
      const resolvedTmux = await resolveTmuxSession(this.deps.exec, query);
      tmux = {
        name: resolvedTmux.name,
        identity: resolvedTmux.writeIdentity ? query.identity : undefined,
        historyLimit: input.tmux.historyLimit,
      };
      this.tmuxSupervisor.recordSpawn(query.identity, resolvedTmux.serverPid, resolvedTmux.name);
    }
    const resolved = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: input.cwd,
        command: { kind: 'argv', command: command.command, args: command.args },
        shellSetup: input.shellSetup,
        shellProfile,
        tmux,
      },
      platform,
      env,
    });
    logLocalPtySpawnWarnings(
      'TuiAgentsRuntime',
      resolved.warnings,
      { conversationId: input.conversationId },
      this.deps.logger
    );
    return { invocation: resolved.invocation };
  }

  private maybeRespawnAfterUnexpectedExit(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number,
    info: PtyExitInfo
  ): boolean {
    if (config.input.tmux || config.intent === 'stopped') return false;
    if (!this.isUnexpectedExit(info)) return false;
    const current = this.configs.get(config.input.conversationId);
    if (!current || current.intent === 'stopped') return false;

    const attempts = this.unexpectedRespawns.get(config.input.conversationId) ?? 0;
    if (attempts >= MAX_UNEXPECTED_RESPAWNS) return false;
    this.unexpectedRespawns.set(config.input.conversationId, attempts + 1);
    setTimeout(() => {
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
      const active = this.sessions.get(config.input.conversationId);
      const latest = this.configs.get(config.input.conversationId);
      if (!active || active !== session || active.pty || !latest || latest.intent === 'stopped') {
        return;
      }
      const sessionId = this.currentProviderSessionId(
        config.input.conversationId,
        latest.input.sessionId
      );
      if (sessionId) {
        this.configs.set(config.input.conversationId, {
          ...latest,
          input: { ...latest.input, sessionId },
          intent: 'resume',
        });
      }
      void this.launchCurrentConfig(config.input.conversationId);
    }, RESPAWN_DELAY_MS);
    return true;
  }

  private isUnexpectedExit(info: PtyExitInfo): boolean {
    return info.exitCode !== 0 || info.signal !== null;
  }

  /**
   * Say, in the log, whether a tmux-backed agent session was destroyed or simply ended.
   *
   * Fire-and-forget: the exit path drives respawn decisions and must not wait on a
   * `tmux list-sessions`, nor fail because of one. A diagnosis of `unknown` — no recorded
   * generation, or a tmux that cannot be reached — stays silent rather than reporting a
   * crash it cannot evidence.
   */
  private async reportTmuxExit(identity: string, info?: PtyExitInfo): Promise<void> {
    try {
      const diagnosis = await this.tmuxSupervisor.diagnose(identity);
      if (isTmuxServerLoss(diagnosis)) {
        // exitCode/signal are what separate an agent that finished from one that was
        // killed. A loss without them reads identically either way, which is the exact
        // ambiguity that left the first real occurrence undiagnosable.
        this.deps.logger.warn('tui-agents: agent session was destroyed by a tmux server loss', {
          identity,
          diagnosis: diagnosis.kind,
          exitCode: info?.exitCode ?? null,
          signal: info?.signal ?? null,
        });
      }
    } catch (error) {
      this.deps.logger.debug('tui-agents: tmux exit diagnosis failed', { error: String(error) });
    }
  }

  private async killTmuxForConfig(config: TuiSessionConfig | undefined): Promise<void> {
    if ((this.deps.platform ?? process.platform) === 'win32') return;
    if (!config?.input.tmux) return;
    const query = tmuxQueryFor(config.input, config.input.tmux);
    for (const sessionName of await findTmuxSessionNames(this.deps.exec, query)) {
      await killTmuxSession(this.deps.exec, sessionName, (error) => {
        this.deps.logger.debug('TuiAgentsRuntime: tmux session not found or already stopped', {
          sessionName,
          error: String(error),
        });
      });
    }
  }

  private normalizePlatformInput(input: TuiAgentStartInput): TuiAgentStartInput {
    if ((this.deps.platform ?? process.platform) !== 'win32' || !input.tmux) return input;
    const { tmux: _tmux, ...normalized } = input;
    return normalized;
  }

  private normalizePersistedInput(input: PersistedTuiAgentStartInput): TuiAgentStartInput {
    const { tmuxSessionName, ...current } = input;
    if (current.tmux || !tmuxSessionName) return this.normalizePlatformInput(current);
    const identity = decodeLegacyTmuxSessionName(tmuxSessionName);
    return this.normalizePlatformInput(identity ? { ...current, tmux: { identity } } : current);
  }
}

function workspaceLabel(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'workspace';
}

/**
 * Names the conversation's tmux session by conversation id alone, so it is the same session for
 * every desktop. The identity the desktop sent contains its own project and task ids.
 */
function tmuxQueryFor(
  input: Pick<TuiAgentStartInput, 'conversationId' | 'cwd'>,
  tmux: NonNullable<TuiAgentStartInput['tmux']>
): TmuxSessionQuery {
  return {
    identity: tmuxSessionIdentity('conversation', input.conversationId),
    aliases: [tmux.identity],
    label: workspaceLabel(input.cwd),
  };
}

function tmuxActivityForInput(
  sessions: readonly TmuxSessionInventoryEntry[],
  input: TuiAgentStartInput
): number | undefined {
  if (!input.tmux) return undefined;
  return matchTmuxSessions(sessions, tmuxQueryFor(input, input.tmux))[0]?.session.activity;
}

function maxNullable(a: number | null, b: number | null | undefined): number | null {
  if (a === null) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}
