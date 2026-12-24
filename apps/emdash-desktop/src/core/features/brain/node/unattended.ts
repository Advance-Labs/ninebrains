import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { Brain, Job } from '@ninebrains/brain-core';
import type {
  ExecRunResult,
  ExecRunSpec,
  McpServerSpec,
  RunBudgets,
} from '@core/features/exec-runs/api/node/types';
import type { JobWorktreeProvisioner } from '@core/features/landing/api';
import type { PackLaunch } from '@core/features/packs/api/launch';
import type { LaunchRouting } from '@core/features/routing/api/node/launch-env';
import { MAX_WALL_CLOCK_MINUTES_PER_JOB } from '../api/factory-budgets';
import { watchSleep } from '../api/sleep-watch';
import type { DispatchLane } from './dispatcher';
import { APP_IDENTITY } from './dispatcher';
import { runLaunchKey, type BrainEndpoint } from './endpoint';
import { buildJobPrompt } from './job-prompt';
import { brainServerEntry, usablePackServers, type BrainMcpRuntime } from './launch-config';

export const DEFAULT_UNATTENDED_BUDGETS: RunBudgets = {
  wallClockMs: 30 * 60_000,
  maxTurns: 60,
};

export interface UnattendedDeps {
  brain: Brain;
  supervisor: {
    run(spec: ExecRunSpec, opts?: { signal?: AbortSignal }): Promise<ExecRunResult>;
  };
  endpoint: Pick<BrainEndpoint, 'url' | 'mint' | 'revoke'>;
  brainMcp: BrainMcpRuntime;
  pack(projectId: string, roleId?: string): Promise<PackLaunch | undefined>;
  siblingWorktrees(laneId: string): string[];
  budgets?: RunBudgets;
  /** The lane's model route; a profile's key is decrypted for this one run. */
  routing?(lane: DispatchLane): Promise<LaunchRouting>;
  /** Default: `buildJobPrompt`. */
  prompt?(job: Job): string;
  /** A run that ended without reporting: true requeues it as `interrupted` instead of failing. */
  interrupted?(result: ExecRunResult | undefined): boolean;
}

/**
 * Runs one job with `claude -p` through the exec supervisor (SEAMS §3.8).
 * The run gets its own token, scoped to the lane and bound to the run id, and
 * the token is revoked when the run ends, however it ends. If the agent exits
 * without reporting, the job fails with the reason; it is never left running.
 * HTTP pack servers are skipped: the supervisor's MCP config is stdio-only.
 */
export async function runJobUnattended(
  deps: UnattendedDeps,
  lane: DispatchLane,
  job: Job
): Promise<ExecRunResult | undefined> {
  const { brain } = deps;
  if (!lane.worktreePath) {
    brain.releaseJob(APP_IDENTITY, job.id);
    return undefined;
  }
  const run = brain.startRun(APP_IDENTITY, {
    jobId: job.id,
    laneId: lane.laneId,
    mode: 'unattended',
  });
  const launchKey = runLaunchKey(run.id);
  let result: ExecRunResult | undefined;
  let failure: string | null = null;
  try {
    const token = deps.endpoint.mint(launchKey, {
      identity: { role: 'lane', laneId: lane.laneId, projectId: lane.projectId },
      projectId: lane.projectId,
      attachmentRoots: [lane.worktreePath],
      runId: run.id,
    });
    const pack = await deps.pack(lane.projectId, lane.roleId);
    const mcpServers: Record<string, McpServerSpec> = {
      brain: brainServerEntry(deps.brainMcp, deps.endpoint.url, token, lane.laneId),
    };
    for (const server of usablePackServers(pack)) {
      if (server.type === 'stdio') mcpServers[server.name] = server;
    }
    if (lane.authProfileId && !deps.routing) {
      throw new Error('this lane runs on a model profile, but model routing is not wired');
    }
    const routing = deps.routing ? await deps.routing(lane) : undefined;
    result = await deps.supervisor.run({
      runId: run.id,
      provider: lane.provider,
      preset: 'worker',
      cwd: lane.worktreePath,
      prompt: (deps.prompt ?? buildJobPrompt)(job),
      budgets: deps.budgets ?? DEFAULT_UNATTENDED_BUDGETS,
      ...(lane.model ? { model: lane.model } : {}),
      mcpServers,
      appendSystemPrompt: pack?.appendSystemPrompt,
      siblingWorktrees: deps.siblingWorktrees(lane.laneId),
      ...(routing
        ? {
            routing: {
              ...routing,
              roleSubagentModel: routing.roleSubagentModel ?? pack?.role?.subagentModel,
            },
          }
        : {}),
    });
    if (!result.ok) failure = `unattended run ended: ${result.reason}`;
  } catch (error) {
    failure = `unattended run could not start: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    deps.endpoint.revoke(launchKey);
    brain.endRun(APP_IDENTITY, run.id, { exitCode: result?.exitCode ?? null });
  }
  const after = brain.getJob(APP_IDENTITY, job.id);
  if (after.state === 'claimed' || after.state === 'running') {
    if (deps.interrupted?.(result)) {
      brain.requeueFactoryJob(APP_IDENTITY, job.id, 'interrupted');
    } else {
      brain.failJob(APP_IDENTITY, job.id, failure ?? 'the run ended without complete_job');
    }
  }
  return result;
}

// --- software factory (K-01) -------------------------------------------------

const WALL_CLOCK_MS = MAX_WALL_CLOCK_MINUTES_PER_JOB * 60_000;
const TICK_MS = 5_000;
/** The most slot waiting one job may leave off its clock: H-06's own hold cap. */
const MAX_EXCLUDED_WAIT_MS = 90 * 60_000;
/** The supervisor's own timer is only the backstop behind `JobClock`. */
const BACKSTOP_MS = 24 * 60 * 60_000;
/** How long a job refused for low disk keeps its slot before it is offered again. */
const DISK_RETRY_MS = 5 * 60_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** Is a gate process working under `worktree` queued for a heavy slot (H-06 `waiting/`)? */
function isWaitingForSlot(worktree: string, dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(join(dir, 'waiting'));
  } catch {
    return false;
  }
  return names.some((name) => {
    try {
      const entry = JSON.parse(readFileSync(join(dir, 'waiting', name), 'utf8')) as {
        pid: number;
        cwd?: string;
        worker?: { pid?: number };
      };
      if (entry.cwd !== worktree && !entry.cwd?.startsWith(worktree + sep)) return false;
      process.kill(entry.worker?.pid ?? entry.pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * A job's wall clock: awake time minus time its gate processes wait for a slot. A tick that
 * arrives far too late means the machine slept; that gap is not counted.
 */
class JobClock {
  slept = false;
  expired = false;
  private used = 0;
  private waited = 0;

  constructor(private readonly waiting: () => boolean) {}

  /** Counts until the returned function is called. */
  run(onExpire: () => void): () => void {
    this.slept = false;
    let last = Date.now();
    const tick = () => {
      const gap = Date.now() - last;
      last = Date.now();
      const asleep = gap > TICK_MS * 3;
      if (asleep) this.slept = true;
      const awake = asleep ? TICK_MS : gap;
      if (this.waited < MAX_EXCLUDED_WAIT_MS && this.waiting()) this.waited += awake;
      else this.used += awake;
      if (this.used >= WALL_CLOCK_MS && !this.expired) {
        this.expired = true;
        onExpire();
      }
    };
    const timer = setInterval(tick, TICK_MS);
    return () => {
      // A sleep that ended the run can be seen before the next tick.
      if (Date.now() - last > TICK_MS * 3) this.slept = true;
      clearInterval(timer);
    };
  }
}

export type FactoryRunnerDeps = Omit<UnattendedDeps, 'prompt' | 'interrupted' | 'budgets'> & {
  worktrees: JobWorktreeProvisioner;
  /** H-06's lease directory, whose `waiting/` entries pause a job's wall clock. */
  slotDir: string;
  onError?(context: string, error: unknown): void;
  /** Ninebrains (I-B): each finished run, for the factory's dollar budget. */
  onResult?(jobId: string, profileId: string | undefined, result: ExecRunResult): Promise<void>;
};

function factoryPrompt(job: Job): string {
  const lines = [
    buildJobPrompt(job),
    'Commit all your work with git before you call complete_job. Only committed work is checked and pushed.',
  ];
  if (job.attempts > 0) {
    lines.push('An earlier attempt failed verification. Call read_inbox for the feedback first.');
  }
  // A requeue's feedback: the app's own words, with any CI output fenced by the landing sync.
  if (job.reason) lines.push('Why the job was requeued:', job.reason);
  return lines.join('\n');
}

/**
 * Runs factory jobs, each in its own worktree on `factory/<jobId>`; the lane is only the
 * concurrency slot and model. The only place a job is requeued as `interrupted`: the Mac
 * slept under its run, the app is quitting, or a previous app left it held.
 */
export class FactoryRunner {
  private readonly active = new Map<string, { stop(): void; done: Promise<void> }>();
  private quitting = false;
  private off: (() => void) | undefined;

  constructor(private readonly deps: FactoryRunnerDeps) {}

  /** Call before dispatch and the gates start: every held factory job belongs to a dead app. */
  start(): void {
    const { brain } = this.deps;
    this.off = brain.events.on('jobChanged', ({ job }) => this.reapIfFinished(job));
    // ponytail: reaps every finished job again on each start (a no-op); persist a mark if it shows.
    for (const job of brain.listJobs(APP_IDENTITY, { includeArchived: true })) {
      if (!job.source) continue;
      if (job.archivedAt === null && ['claimed', 'running', 'verifying'].includes(job.state)) {
        brain.requeueFactoryJob(APP_IDENTITY, job.id, 'interrupted');
      }
      this.reapIfFinished(job);
    }
  }

  /** Kills every factory run's process group and requeues its job. */
  async dispose(): Promise<void> {
    this.quitting = true;
    this.off?.();
    const runs = [...this.active.values()];
    this.stop();
    await Promise.all(runs.map((run) => run.done.catch(() => undefined)));
  }

  /** STOP: ends every factory run, also one still provisioning. */
  stop(): void {
    for (const run of this.active.values()) run.stop();
  }

  run(lane: DispatchLane, job: Job): Promise<void> {
    const controller = new AbortController();
    const done = this.drive(lane, job, controller.signal).finally(() => this.active.delete(job.id));
    this.active.set(job.id, { stop: () => controller.abort(), done });
    return done;
  }

  private reapIfFinished(job: Job): void {
    const landed = job.landing?.state === 'landed' || job.landing?.state === 'closed';
    if (!job.source || (!landed && job.archivedAt === null)) return;
    this.active.get(job.id)?.stop();
    void this.deps.worktrees
      .reap(job.id)
      .catch((error: unknown) => this.deps.onError?.('factory: reap failed', error));
  }

  private async drive(lane: DispatchLane, job: Job, signal: AbortSignal): Promise<void> {
    const { brain, worktrees, slotDir } = this.deps;
    const stillClaimed = () => {
      const now = brain.getJob(APP_IDENTITY, job.id);
      return now.state === 'claimed' && now.archivedAt === null;
    };
    const stopWatching = watchSleep();
    let slept = false;
    let provisioned: Awaited<ReturnType<JobWorktreeProvisioner['provision']>>;
    try {
      provisioned = await worktrees.provision(job);
    } finally {
      slept = stopWatching();
    }
    // A quit leaves the job held; `start()` requeues it as interrupted.
    if (this.quitting || !stillClaimed()) return;
    if (signal.aborted) {
      brain.releaseJob(APP_IDENTITY, job.id);
      return;
    }
    if (!provisioned.success) {
      if (slept) {
        brain.requeueFactoryJob(APP_IDENTITY, job.id, 'interrupted');
      } else if (provisioned.error === 'disk_floor') {
        // Low disk passes on its own. Releasing at once would be re-dispatched in a tight loop.
        await pause(DISK_RETRY_MS, signal);
        if (!this.quitting && stillClaimed()) brain.releaseJob(APP_IDENTITY, job.id);
      } else {
        brain.blockJob(APP_IDENTITY, job.id, `no factory worktree: ${provisioned.error}`);
      }
      return;
    }
    const { worktreePath } = provisioned.data;
    const clock = new JobClock(() => isWaitingForSlot(worktreePath, slotDir));
    let current = brain.getJob(APP_IDENTITY, job.id);
    do {
      const expiry = new AbortController();
      const stopClock = clock.run(() => expiry.abort());
      const abort = AbortSignal.any([signal, expiry.signal]);
      try {
        const result = await runJobUnattended(
          {
            ...this.deps,
            budgets: { ...DEFAULT_UNATTENDED_BUDGETS, wallClockMs: BACKSTOP_MS },
            supervisor: {
              run: async (spec) => {
                const result = await this.deps.supervisor.run(spec, { signal: abort });
                stopClock();
                return clock.expired ? { ...result, reason: 'wall-clock' } : result;
              },
            },
            siblingWorktrees: () =>
              this.deps.siblingWorktrees('').filter((path) => path !== worktreePath),
            prompt: factoryPrompt,
            interrupted: (result) => this.quitting || (clock.slept && !result?.ok),
          },
          { ...lane, worktreePath },
          current
        );
        if (result) {
          await this.deps
            .onResult?.(job.id, lane.authProfileId, result)
            .catch((error: unknown) =>
              this.deps.onError?.('factory: run spend not recorded', error)
            );
        }
      } finally {
        stopClock();
      }
      await this.verified(job.id, signal);
      current = brain.getJob(APP_IDENTITY, job.id);
      // The gates send a failed attempt back to `running`; nothing else would pick it up.
    } while (current.state === 'running' && !signal.aborted);
    // STOP while the gates run or before the next run: give the job back with its attempts.
    // A gate verdict that lands later finds it no longer verifying and is dropped.
    if ((current.state === 'running' || current.state === 'verifying') && !this.quitting) {
      brain.requeueFactoryJob(APP_IDENTITY, job.id, 'interrupted');
    }
  }

  /** Resolves once the job has left `verifying`, or the run is being stopped. */
  private verified(jobId: string, signal: AbortSignal): Promise<void> {
    const { brain } = this.deps;
    const pending = () => brain.getJob(APP_IDENTITY, jobId).state === 'verifying';
    if (signal.aborted || !pending()) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        off();
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const off = brain.events.on('jobChanged', ({ job }) => {
        if (job.id === jobId && job.state !== 'verifying') finish();
      });
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}
