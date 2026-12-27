import { existsSync } from 'node:fs';
import { err, ok, type Result } from '@emdash/shared';
import {
  CycleError,
  ForbiddenError,
  IllegalTransitionError,
  InvalidInputError,
  mergedUnchanged,
  NotFoundError,
  type Brain,
  type GateKind,
  type Identity,
} from '@ninebrains/brain-core';
import type {
  ExecRunResult,
  ExecRunSpec,
  RunBudgets,
} from '@core/features/exec-runs/api/node/types';
import type { JobWorktreeProvisioner } from '@core/features/landing/api';
import type { LaneConfig, LaneRunMode } from '@core/features/lanes/api';
import type { PackLaunch } from '@core/features/packs/api/launch';
import type { LaunchRouting } from '@core/features/routing/api/node/launch-env';
import { usd } from '@core/features/routing/api/node/price';
import type { ProfilePrice } from '@core/features/routing/api/profile';
import type { BrainAddress, BrainDispatcherView, BrainError } from '../api';
import { pastePrompt, type LaneAgentState } from './attended';
import { BrainSessions, type BrainSessionPorts } from './brain-sessions';
import { BrainViews, doneView, noteView } from './brain-views';
import { isFactoryJob, type FactoryBudgetGate } from './budgets';
import { APP_IDENTITY, Dispatcher, type DispatchLane } from './dispatcher';
import { brainLaunchKey, laneLaunchKey, type BrainEndpoint } from './endpoint';
import { brainEvents } from './event-host';
import { removeLaunchDir, sweepLaunchDirs } from './lane-files';
import {
  brainCliCommandLine,
  buildLaneLaunch,
  type BrainMcpRuntime,
  type UpstreamLaunchArgs,
} from './launch-config';
import { stopEverything } from './stop';
import {
  DEFAULT_UNATTENDED_BUDGETS,
  FactoryRunner,
  runJobUnattended,
  type UnattendedDeps,
} from './unattended';
import { startVerification, type GateRunnerPort, type VerificationHandler } from './verification';

/** The user acting in the UI. Lane replies to a user message land in `brain:user`. */
export const USER_IDENTITY: Identity = { role: 'brain', brainId: 'user' };

const BRAIN_MODE_PROMPT = [
  'You are a Ninebrains Brain: you plan and coordinate, you do not write the code yourself.',
  'Break the work into jobs with create_job (use dependsOn for order), and read lane reports with read_inbox.',
  'The app dispatches ready jobs to idle lanes; you do not need to assign them.',
].join(' ');

export type BrainLaneInfo = DispatchLane & { taskId: string; conversationId: string };

/** The lanes side, bound by the composition root from LaneService. */
export interface BrainLanesPort {
  list(): BrainLaneInfo[];
  sendInput(conversationId: string, data: string): Promise<void>;
  stop(laneId: string): Promise<void>;
  /** Persists the lane's run mode with the lane. Throws when the lane does not exist. */
  setMode(laneId: string, mode: LaneRunMode): Promise<void>;
  subscribe(listener: () => void): () => void;
  /** Re-derives lane lights after job state changed. */
  refresh(): void;
}

/** What routing needs to know about a lane. */
export interface RoutingLane {
  laneId: string;
  provider: 'claude' | 'codex';
  subagentModel?: string;
  authProfileId?: string;
}

/** The routing side, bound by the composition root (routing's `node/` may not be imported). */
export interface BrainRoutingPort {
  /** The lane's route. For a profile it decrypts the key, for one launch (SEC-40). */
  prepare(lane: RoutingLane): Promise<LaunchRouting>;
}

export interface BrainSupervisorPort {
  run(spec: ExecRunSpec): Promise<ExecRunResult>;
  killAll(): Promise<void>;
  clearStop(): void;
  readonly activeRunIds: string[];
}

export interface BrainServiceDeps {
  brain: Brain;
  endpoint: BrainEndpoint;
  userDataDir: string;
  brainMcp: BrainMcpRuntime;
  /** The bundled `brain-cli/bin.mjs`; without it there is no TUI to open from a task. */
  brainCliBin?: string;
  lanes: BrainLanesPort;
  sessions: BrainSessionPorts;
  supervisor: BrainSupervisorPort;
  packs?: { resolvePackLaunch(projectId: string, roleId?: string): Promise<PackLaunch> };
  /** For `verification: 'internal'` only; without it a verifying job is marked done unverified. */
  gateRunner?: GateRunnerPort;
  /**
   * `'external'` when the gates slice's runner (`createGatesServices`) owns `verifying` jobs:
   * the internal hand-off then stays off, or the two race (gates README, "Wiring").
   * Default `'internal'`.
   */
  verification?: 'internal' | 'external';
  claudeConfigDir?: string;
  /** Model routing. Without it a lane on a model profile refuses to launch. */
  routing?: BrainRoutingPort;
  /** The software factory's budgets and Pause; wired only with `FACTORY_ENABLED`. */
  factory?: {
    gate: FactoryBudgetGate;
    /** H-10's presence helper. Resume runs only after it resolves true (R5-4). */
    confirmPresence(reason: string): Promise<boolean>;
    /**
     * J-05: Resume with a factory host, which asks for presence itself and runs `resumeHere` once
     * confirmed. Undefined without a host.
     */
    resumeWithHost?(
      reason: string,
      resumeHere: () => Promise<void>
    ): Promise<'refused' | 'resumed' | 'host_unanswered'> | undefined;
    /** Runs once a Resume is stored: a new intake pass, which `gate` waits for. */
    onResume?(): Promise<void>;
    /** The model profile's own price (SEC-43). */
    priceOf?(profileId: string): ProfilePrice | undefined;
  };
  onError(context: string, error: unknown): void;
  sleep?(ms: number): Promise<void>;
  dispatch?: { intervalMs?: number; debounceMs?: number; submitDelayMs?: number };
  unattendedBudgets?: RunBudgets;
  /** Software factory (K-01): wired only with `FACTORY_ENABLED`. */
  jobWorktrees?: JobWorktreeProvisioner & { roots(): string[]; slotDir: string };
}

const brainLaunchId = (brainId: string) => `brain-${brainId}`.slice(0, 64);

/** Pack launches differ by role (prompt, gates), so the cache is per project and role. */
const packCacheKey = (projectId: string, roleId: string | undefined) =>
  `${projectId}|${roleId ?? ''}`;

function toBrainError(error: unknown): BrainError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof NotFoundError) return { type: 'not-found', message };
  if (error instanceof ForbiddenError) return { type: 'forbidden', message };
  if (error instanceof CycleError || error instanceof IllegalTransitionError) {
    return { type: 'conflict', message };
  }
  if (error instanceof InvalidInputError) return { type: 'invalid', message };
  return { type: 'internal', message: 'The Brain could not do that.' };
}

function attempt<T>(onError: BrainServiceDeps['onError'], fn: () => T): Result<T, BrainError> {
  try {
    return ok(fn());
  } catch (error) {
    const mapped = toBrainError(error);
    if (mapped.type === 'internal') onError('brain: operation failed', error);
    return err(mapped);
  }
}

/**
 * The Brain wired into the app (Phase 2): owns the Brain, its endpoint tokens,
 * the dispatcher, the verification hand-off, Brain sessions and the read
 * models, and implements every `brain` wire procedure.
 */
export class BrainService {
  readonly brain: Brain;
  readonly views: BrainViews;
  readonly sessions: BrainSessions;
  readonly dispatcher: Dispatcher;
  private readonly verification: VerificationHandler;
  private readonly packCache = new Map<string, PackLaunch>();
  /** Profile routes prepared for the next launch of a lane, taken once (or why they failed). */
  private readonly preparedRoutes = new Map<string, LaunchRouting | Error>();
  private readonly offs: Array<() => void> = [];
  private readonly factory: FactoryRunner | undefined;

  constructor(private readonly deps: BrainServiceDeps) {
    this.brain = deps.brain;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    this.sessions = new BrainSessions(deps.sessions, (brainId) =>
      this.release(brainLaunchKey(brainId), brainLaunchId(brainId))
    );
    const unattended: UnattendedDeps = {
      brain: deps.brain,
      supervisor: deps.supervisor,
      endpoint: deps.endpoint,
      brainMcp: deps.brainMcp,
      pack: (projectId, roleId) => this.pack(projectId, roleId),
      siblingWorktrees: (laneId) => this.siblingWorktrees(laneId),
      budgets: deps.unattendedBudgets,
      routing: (lane) => this.routeFor(lane),
      // J-02: every run's cost, factory worktree runs included, counts toward the dollar budget.
      onResult: (jobId, profileId, result) => this.recordRunSpend(jobId, profileId, result),
    };
    if (deps.jobWorktrees) {
      this.factory = new FactoryRunner({
        ...unattended,
        worktrees: deps.jobWorktrees,
        slotDir: deps.jobWorktrees.slotDir,
        onError: deps.onError,
      });
    }
    // The dispatcher first: the views read its state as soon as they are built.
    this.dispatcher = new Dispatcher(
      {
        brain: deps.brain,
        lanes: () => deps.lanes.list(),
        paste: (lane, prompt) => {
          const info = deps.lanes.list().find((candidate) => candidate.laneId === lane.laneId);
          if (!info) return Promise.resolve('not-ready');
          return pastePrompt(
            {
              state: () => this.agentOf(lane.laneId),
              write: (data) => deps.lanes.sendInput(info.conversationId, data),
              sleep,
            },
            prompt,
            deps.dispatch?.submitDelayMs
          );
        },
        runUnattended: async (lane, job) => {
          if (job.source && this.factory) await this.factory.run(lane, job);
          else await runJobUnattended(unattended, lane, job);
        },
        factory: deps.factory?.gate,
        isFactory: (job) => this.factory !== undefined && job.source !== undefined,
        onError: deps.onError,
        onChange: () => this.views.schedule(),
      },
      deps.dispatch
    );
    this.views = new BrainViews(
      deps.brain,
      () => this.inboxes(),
      () => this.dispatcherView(),
      deps.onError
    );
    this.verification =
      deps.verification === 'external'
        ? { settled: async () => undefined, dispose: () => undefined }
        : startVerification({
            brain: deps.brain,
            gateRunner: deps.gateRunner,
            onError: deps.onError,
          });
  }

  start(): void {
    sweepLaunchDirs(this.deps.userDataDir);
    const { brain, lanes } = this.deps;
    this.offs.push(
      lanes.subscribe(() => this.dispatcher.schedule()),
      this.sessions.onChange(() => this.views.setSessions(this.sessions.list())),
      brain.events.on('jobChanged', ({ job }) => {
        lanes.refresh();
        brainEvents.emit(undefined, {
          type: 'job-changed',
          jobId: job.id,
          projectId: job.projectId,
          state: job.state,
        });
      }),
      brain.events.on('jobBlocked', ({ job, reason }) =>
        brainEvents.emit(undefined, {
          type: 'job-blocked',
          jobId: job.id,
          projectId: job.projectId,
          reason,
        })
      ),
      brain.events.on('messageSent', ({ message }) =>
        brainEvents.emit(undefined, { type: 'message', messageId: message.id, to: message.to })
      ),
      brain.events.on('factoryPause', () => this.views.schedule())
    );
    // A Pause survives a restart, so the banner must show before the first factory dispatch.
    void this.deps.factory?.gate
      .load()
      .then(() => this.views.schedule())
      .catch((error: unknown) => this.deps.onError('brain: factory pause not read', error));
    void this.sessions.initialize();
    this.factory?.start();
    this.dispatcher.start();
    this.views.refresh();
  }

  async dispose(): Promise<void> {
    this.dispatcher.dispose();
    await this.factory?.dispose();
    this.verification.dispose();
    this.views.dispose();
    for (const off of this.offs.splice(0)) off();
    await this.deps.endpoint.close();
  }

  /** Resolves once every queued verification has settled. For tests. */
  verificationSettled(): Promise<void> {
    return this.verification.settled();
  }

  // --- launch (SEAMS §3.7) --------------------------------------------------

  /** `resolveLaneLaunch` for conversations that are Brain sessions (lanes go through LaneService). */
  resolveSessionLaunch(conversationId: string, upstream: UpstreamLaunchArgs & { cwd: string }) {
    const session = this.sessions.byConversation(conversationId);
    if (!session) return undefined;
    const { brainId, projectId } = session;
    return buildLaneLaunch(
      this.launchDeps(),
      {
        launchKey: brainLaunchKey(brainId),
        launchId: brainLaunchId(brainId),
        provider: 'claude',
        worktree: upstream.cwd,
        grant: { identity: { role: 'brain', brainId }, projectId, attachmentRoots: [upstream.cwd] },
        siblingWorktrees: this.siblingWorktrees(null),
        pack: {
          mcpServers: [],
          appendSystemPrompt: BRAIN_MODE_PROMPT,
          defaultGates: [],
          warnings: [],
        },
      },
      upstream
    );
  }

  /** The lanes slice's `LaneBrainPort` (structurally typed; lanes node may not be imported). */
  laneBrainPort() {
    return {
      prepareLaunch: async (lane: LaneConfig) => {
        await this.pack(lane.projectId, lane.roleId);
        await this.prepareRoute(lane);
      },
      resolveLaunch: (lane: LaneConfig, upstream: UpstreamLaunchArgs & { cwd: string }) =>
        buildLaneLaunch(
          this.launchDeps(),
          {
            launchKey: laneLaunchKey(lane.laneId),
            launchId: lane.laneId,
            provider: lane.provider,
            worktree: upstream.cwd,
            grant: {
              identity: { role: 'lane', laneId: lane.laneId, projectId: lane.projectId },
              projectId: lane.projectId,
              attachmentRoots: [upstream.cwd],
            },
            laneHint: lane.laneId,
            siblingWorktrees: this.siblingWorktrees(lane.laneId),
            pack: this.packCache.get(packCacheKey(lane.projectId, lane.roleId)),
            routing: this.takeRoute(lane),
          },
          upstream
        ),
      releaseLaunch: (laneId: string) => {
        this.preparedRoutes.delete(laneId);
        this.release(laneLaunchKey(laneId), laneId);
      },
      override: (laneId: string) => {
        const held = this.brain.listJobs(APP_IDENTITY, {
          laneId,
          states: ['claimed', 'running', 'verifying', 'blocked'],
          limit: 1,
        })[0];
        if (!held) return undefined;
        const job = held.state === 'verifying' || held.state === 'blocked' ? held.state : undefined;
        return { job, activeJobId: held.id };
      },
    };
  }

  // --- procedures ------------------------------------------------------------

  createJob(input: {
    projectId: string;
    title: string;
    body?: string;
    dependsOn?: string[];
    gates?: string[];
    gateKind?: GateKind;
  }) {
    return attempt(this.deps.onError, () => {
      const { gates, gateKind } = input;
      const job = this.brain.createJob(USER_IDENTITY, {
        projectId: input.projectId,
        title: input.title,
        body: input.body,
        dependsOn: input.dependsOn,
        // The user's own surface: any kind, including the weaker ones agents may not declare.
        gateSpec:
          gates || gateKind
            ? { gates: gates ?? [], ...(gateKind ? { kind: gateKind } : {}) }
            : undefined,
      });
      return { jobId: job.id };
    });
  }

  linkJobs(from: string, to: string) {
    return attempt(this.deps.onError, () => void this.brain.linkJobs(USER_IDENTITY, from, to));
  }

  requeueJob(jobId: string) {
    return attempt(this.deps.onError, () => void this.brain.requeueJob(USER_IDENTITY, jobId));
  }

  sendMessage(input: { fromBrainId: string; to: BrainAddress; body: string }) {
    return attempt(this.deps.onError, () => {
      const from: Identity = { role: 'brain', brainId: input.fromBrainId };
      return { messageId: this.brain.sendMessage(from, { to: input.to, body: input.body }).id };
    });
  }

  readInbox(address: BrainAddress, includeRead = false) {
    return attempt(this.deps.onError, () =>
      this.brain.readInbox(USER_IDENTITY, { address, includeRead, limit: 100 }).map((m) => ({
        id: m.id,
        from: m.from,
        to: m.to,
        body: m.body,
        at: m.createdAt,
        readAt: m.readAt,
        untrusted: m.from.kind === 'lane',
      }))
    );
  }

  listDone(projectId: string, limit = 200) {
    return attempt(this.deps.onError, () => {
      const notes = this.brain.listNotes(APP_IDENTITY, { projectId, limit: 500 });
      return this.brain
        .listDone(APP_IDENTITY, { projectId, limit })
        .map((entry) => doneView(this.brain, entry, notes));
    });
  }

  listNotes(projectId: string, limit = 200) {
    return attempt(this.deps.onError, () =>
      this.brain.listNotes(APP_IDENTITY, { projectId, limit }).map(noteView)
    );
  }

  startBrain(projectId: string) {
    return this.sessions.start(projectId);
  }

  stopBrain(brainId: string) {
    return this.sessions.stop(brainId);
  }

  setDispatcherPaused(paused: boolean): Result<void, BrainError> {
    if (!paused && this.dispatcher.state.stopLatched) {
      return err({ type: 'conflict', message: 'STOP is latched. Clear it first.' });
    }
    this.dispatcher.setPaused(paused);
    return ok(undefined);
  }

  /** Ninebrains: clears the factory's Pause. Main asks for presence first (R5-4). */
  async resumeFactory(): Promise<Result<void, BrainError>> {
    const { factory } = this.deps;
    if (!factory) return err({ type: 'unavailable', message: 'The factory is off.' });
    const reason = 'resume factory dispatch';
    const resumeHere = async () => {
      await factory.gate.resume();
      // Not awaited: Resume answers now, and the gate holds factory jobs until the pass is over.
      void factory
        .onResume?.()
        .catch((error: unknown) => this.deps.onError('brain: intake after Resume failed', error));
      this.dispatcher.schedule();
    };
    try {
      const withHost = await factory.resumeWithHost?.(reason, resumeHere);
      if (withHost === 'host_unanswered') {
        return err({
          type: 'unavailable',
          message:
            'Resumed here, but the factory host did not answer. If it is still paused, it pauses this desktop again.',
        });
      }
      if (withHost === 'resumed') return ok(undefined);
      if (withHost === 'refused' || !(await factory.confirmPresence(reason))) {
        return err({ type: 'forbidden', message: 'Resume was not confirmed.' });
      }
      await resumeHere();
    } catch (error) {
      this.deps.onError('brain: factory resume failed', error);
      return err({ type: 'internal', message: 'The Brain could not do that.' });
    }
    return ok(undefined);
  }

  /** Holds new factory jobs until Resume. Stopping needs no presence; only starting does. */
  async pauseFactory(reason: string): Promise<Result<void, BrainError>> {
    const { factory } = this.deps;
    if (!factory) return err({ type: 'unavailable', message: 'The factory is off.' });
    try {
      await factory.gate.pause('user', reason);
    } catch (error) {
      this.deps.onError('brain: factory pause failed', error);
      return err({ type: 'internal', message: 'The Brain could not do that.' });
    }
    this.dispatcher.schedule();
    return ok(undefined);
  }

  /** Ninebrains: factory PRs opened, and how many were merged exactly as pushed (V-04). */
  factoryStats() {
    return attempt(this.deps.onError, () => {
      const opened = this.brain
        .listJobs(APP_IDENTITY, { includeArchived: true })
        .flatMap((job) => (job.landing && job.landing.prNumber !== null ? [job.landing] : []));
      return { opened: opened.length, mergedUnchanged: opened.filter(mergedUnchanged).length };
    });
  }

  /** Persists the mode with the lane first, so a restart keeps it (the dispatcher mirrors it). */
  async setLaneMode(laneId: string, mode: LaneRunMode): Promise<Result<void, BrainError>> {
    try {
      await this.deps.lanes.setMode(laneId, mode);
    } catch (error) {
      return err({
        type: 'not-found',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    this.dispatcher.setMode(laneId, mode);
    return ok(undefined);
  }

  private readonly stopListeners = new Set<() => void>();

  /** Fires when STOP latches or clears, from any entry point (renderer, app menu, tray). */
  onStopChange(listener: () => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  private notifyStop(latched: boolean): void {
    brainEvents.emit(undefined, { type: 'stop', latched });
    for (const listener of this.stopListeners) {
      try {
        listener();
      } catch (error) {
        this.deps.onError('brain: STOP listener failed', error);
      }
    }
  }

  /** The shell line a task terminal types to open the operator TUI for `projectId`. */
  cliCommand(projectId: string): Result<{ commandLine: string }, BrainError> {
    const { brainCliBin, brainMcp, userDataDir } = this.deps;
    if (!brainCliBin || !existsSync(brainCliBin)) {
      return err({ type: 'unavailable', message: 'The brain CLI is not built or bundled.' });
    }
    // The id is typed into an interactive shell, so it is allow-listed rather than deny-listed:
    // no control byte, no `!` (csh history expands it even inside single quotes), no quoting games.
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(projectId)) {
      return err({ type: 'invalid', message: 'Not a valid project id.' });
    }
    // ponytail: POSIX shells only. A Windows task terminal needs a PowerShell/cmd form.
    if (process.platform === 'win32') {
      return err({
        type: 'unavailable',
        message: 'The Brain TUI is not available on Windows yet.',
      });
    }
    const runtime = { execPath: brainMcp.execPath, binPath: brainCliBin };
    return ok({ commandLine: brainCliCommandLine(runtime, userDataDir, projectId) });
  }

  /** Global STOP (SEC-30). Latches until `clearStop`. */
  async stopAll(): Promise<Result<{ killedRuns: number; stoppedLanes: number }, BrainError>> {
    const { supervisor, lanes, onError } = this.deps;
    const result = await stopEverything({
      latch: () => this.dispatcher.latch(),
      killAllRuns: () => {
        const killed = supervisor.killAll();
        this.factory?.stop();
        return killed;
      },
      activeRunCount: () => supervisor.activeRunIds.length,
      dispatchedAttendedLanes: () =>
        lanes
          .list()
          .filter((lane) => this.dispatcher.modeOf(lane.laneId) === 'attended')
          .filter((lane) => {
            const [held] = this.brain.listJobs(APP_IDENTITY, {
              laneId: lane.laneId,
              states: ['claimed', 'running'],
              limit: 1,
            });
            // A factory job runs unattended in its own worktree: the lane's session never had it.
            return held !== undefined && !(held.source && this.factory);
          })
          .map((lane) => lane.laneId),
      stopLane: async (laneId) => {
        // Requeue first and synchronously: the docs promise the held job goes back to
        // `ready` as part of STOP, not as a side effect of the lane's terminal reporting its
        // own exit (which may be slow, or never arrive at all if the process ignores signals
        // until SIGKILL). Doing this before the (possibly slow) lane stop keeps the two
        // outcomes from racing each other.
        this.requeueHeldJob(laneId);
        await lanes.stop(laneId);
      },
      onError,
      onStopped: () => {
        this.views.schedule();
        this.notifyStop(true);
      },
    });
    return ok({ killedRuns: result.killedRuns, stoppedLanes: result.stoppedLanes });
  }

  /**
   * STOP (SEC-30): gives back the job a stopped lane was holding, so it never sits in
   * `claimed`/`running` for a lane that no longer has an agent working it. `claimed` jobs have
   * a direct edge back to `ready`; `running` jobs do not (state-machine.ts), so they are failed
   * and immediately requeued instead — one synchronous pair of calls, nothing can interleave
   * between them. Best-effort and idempotent: this reads the lane's held job fresh right before
   * acting, and if some other path (the dispatcher's own not-ready release, a second STOP) has
   * already moved it, there is nothing left to do.
   *
   * Deliberately not `HELD_STATES`: a `verifying` job's lane has already called `complete_job`,
   * and its gates run under the supervisor that STOP kills, so there is no agent work to hand
   * back (a process that outlives `complete_job` is R14). Like a manual requeue, the requeue
   * resets the attempt budget; the job's history shows a `failed` step with the STOP reason.
   * A paste already in flight still reaches the stopping lane's terminal, which may act on it
   * until the kill lands, but it can no longer complete the job: the Brain has released it (T42).
   */
  private requeueHeldJob(laneId: string): void {
    const held = this.brain.listJobs(APP_IDENTITY, {
      laneId,
      states: ['claimed', 'running'],
      limit: 1,
    })[0];
    if (!held) return;
    try {
      if (held.state === 'claimed') {
        this.brain.releaseJob(APP_IDENTITY, held.id);
      } else {
        this.brain.failJob(APP_IDENTITY, held.id, 'STOP: the lane holding this job was stopped');
        this.brain.requeueJob(APP_IDENTITY, held.id);
      }
    } catch (error) {
      this.deps.onError('brain: STOP requeue failed', error);
    }
  }

  clearStop(): Result<void, BrainError> {
    this.deps.supervisor.clearStop();
    // Not `setPaused(false)`: Clear STOP must not resume a dispatcher the user paused (T37).
    this.dispatcher.clearStop();
    this.notifyStop(false);
    return ok(undefined);
  }

  // --- internals ---------------------------------------------------------------

  private launchDeps() {
    return {
      userDataDir: this.deps.userDataDir,
      endpoint: this.deps.endpoint,
      brainMcp: this.deps.brainMcp,
      claudeConfigDir: this.deps.claudeConfigDir,
    };
  }

  private release(launchKey: string, launchId: string): void {
    this.deps.endpoint.revoke(launchKey);
    try {
      removeLaunchDir(this.deps.userDataDir, launchId);
    } catch (error) {
      this.deps.onError('brain: launch cleanup failed', error);
    }
  }

  /** A project's pack launch for one role (or none): its prompt, servers and gates differ. */
  private async pack(projectId: string, roleId?: string): Promise<PackLaunch | undefined> {
    if (!this.deps.packs) return undefined;
    const key = packCacheKey(projectId, roleId);
    try {
      const launch = await this.deps.packs.resolvePackLaunch(projectId, roleId);
      this.packCache.set(key, launch);
      return launch;
    } catch (error) {
      this.deps.onError('brain: pack launch failed', error);
      return this.packCache.get(key);
    }
  }

  // --- model routing (docs/plans/2026-09-12-model-routing.md) -----------------

  /** A lane's route. A profile needs the routing port, which decrypts its key. */
  private async routeFor(lane: RoutingLane): Promise<LaunchRouting> {
    if (!lane.authProfileId) {
      return { auth: { mode: 'subscription' }, subagentModel: lane.subagentModel };
    }
    if (!this.deps.routing) throw new Error('Model routing is not available in this build.');
    return this.deps.routing.prepare(lane);
  }

  /** Before a lane launch: resolve its route (async), so the sync launch hook can take it. */
  private async prepareRoute(lane: LaneConfig): Promise<void> {
    this.preparedRoutes.delete(lane.laneId);
    if (!lane.authProfileId) return;
    try {
      this.preparedRoutes.set(lane.laneId, await this.routeFor(lane));
    } catch (error) {
      this.preparedRoutes.set(
        lane.laneId,
        error instanceof Error ? error : new Error(String(error))
      );
    }
  }

  /**
   * The launch hook's route, taken once so a decrypted key lives only until its launch. A
   * profile lane with no prepared route fails its launch; it never falls back to the
   * subscription.
   */
  private takeRoute(lane: LaneConfig): LaunchRouting {
    if (!lane.authProfileId) {
      return { auth: { mode: 'subscription' }, subagentModel: lane.subagentModel };
    }
    const prepared = this.preparedRoutes.get(lane.laneId);
    this.preparedRoutes.delete(lane.laneId);
    if (prepared instanceof Error) throw prepared;
    if (!prepared) throw new Error('The lane’s model profile was not prepared. Relaunch the lane.');
    return prepared;
  }

  /**
   * A factory job's run (worker or reviewer) at list price, toward the day's dollar budget
   * (SEC-43). Runs of the user's own jobs are not counted.
   */
  async recordRunSpend(
    jobId: string,
    profileId: string | null | undefined,
    result: Pick<ExecRunResult, 'usage' | 'costUsd'>
  ): Promise<void> {
    const { factory } = this.deps;
    const job = this.deps.brain.store.getJob(jobId);
    if (!factory || !job || !isFactoryJob(job)) return;
    const price = profileId ? factory.priceOf?.(profileId) : undefined;
    const own = price ? usd(result.usage, price) : undefined;
    // ponytail: a subscription run has no profile price, so the CLI's list-price total stands
    // in; a run killed before reporting one adds nothing (the wall clock is its backstop).
    await factory.gate.recordSpend(own?.priced ? own.usd : (result.costUsd ?? 0));
  }

  private agentOf(laneId: string): LaneAgentState | undefined {
    return this.deps.lanes.list().find((lane) => lane.laneId === laneId)?.agent;
  }

  private siblingWorktrees(laneId: string | null): string[] {
    const lanes = this.deps.lanes
      .list()
      .filter((lane) => lane.laneId !== laneId)
      .flatMap((lane) => (lane.worktreePath ? [lane.worktreePath] : []));
    const sessions = this.sessions
      .ids()
      .flatMap((brainId) => this.sessions.worktreeOf(brainId) ?? []);
    // A factory run filters its own path out of these.
    return [...lanes, ...sessions, ...(this.deps.jobWorktrees?.roots() ?? [])];
  }

  private inboxes(): BrainAddress[] {
    return [
      ...this.deps.lanes.list().map((lane) => ({ kind: 'lane' as const, id: lane.laneId })),
      ...this.sessions.ids().map((id) => ({ kind: 'brain' as const, id })),
      { kind: 'brain', id: 'user' },
    ];
  }

  private factoryPauseView(): BrainDispatcherView['factoryPause'] {
    const pause = this.deps.factory?.gate.current;
    if (!pause?.paused) return null;
    return { reasons: pause.reason?.split('\n') ?? [], source: pause.source };
  }

  private dispatcherView(): BrainDispatcherView {
    const state = this.dispatcher.state;
    return {
      paused: state.paused,
      factoryPause: this.factoryPauseView(),
      stopLatched: state.stopLatched,
      laneModes: state.laneModes,
      activeRuns: this.deps.supervisor.activeRunIds.length,
      // Either owner counts as connected: the internal hand-off holds a `gateRunner`, while
      // `verification: 'external'` means the gates slice's runner owns `verifying` jobs and no
      // `gateRunner` is passed here at all. Reading only `gateRunner` reported "gates off" —
      // i.e. "finished work is unverified" — on every build that wires gates externally, which
      // is how the desktop composition root wires them.
      gatesConnected: this.deps.gateRunner !== undefined || this.deps.verification === 'external',
      unattendedBudgets: this.deps.unattendedBudgets ?? DEFAULT_UNATTENDED_BUDGETS,
    };
  }
}
