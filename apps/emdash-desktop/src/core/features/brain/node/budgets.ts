/**
 * J-02: the software factory's dispatch budgets and persistent Pause (design
 * "Dispatch budgets", contracts §4). Gates factory jobs (those with a `source`)
 * only; the user's own jobs are never held. The per-job wall clock is K-01's.
 */
import type { Brain, Job } from '@ninebrains/brain-core';
import type { BaseCiStatus } from '@core/features/landing/api';
import {
  BUDGET_TZ,
  MAX_JOBS_PER_DAY,
  MIN_FREE_DISK_GB,
  PAUSE_AFTER_CONSECUTIVE_BLOCKS,
  PAUSE_ON_BASE_RED,
  type FactoryBudgets,
  type FactoryPause,
} from '../api/factory-budgets';
import { DEFAULT_FACTORY_STATE, type FactoryState } from '../contributions/settings';
import { APP_IDENTITY } from './dispatcher';

export interface FactoryGateDeps {
  brain: Brain;
  budgets(): Promise<FactoryBudgets>;
  state: { get(): Promise<FactoryState>; set(next: FactoryState): Promise<void> };
  freeDiskGb(): Promise<number>;
  baseCi?: BaseCiStatus;
  /**
   * Whether what the rules rely on (the job's source, its base CI) was read since `pause` was
   * written. False holds the job as `ready`, with no Pause. Asked again on a later round, so it
   * must not wait for a read. Absent: always true.
   */
  ready?(job: Job, pause: FactoryPause): boolean;
  now?(): number;
}

export const isFactoryJob = (job: Job): boolean => job.source != null;

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: BUDGET_TZ });

export class FactoryBudgetGate {
  /** Last Pause record read or written, for the synchronous read models. */
  current: FactoryPause = DEFAULT_FACTORY_STATE.pause;
  /**
   * K's landing sync implements it and is built after this gate, so it is bound late.
   * Absent: base CI is unknown and never trips.
   */
  baseCi: BaseCiStatus | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: FactoryGateDeps) {
    this.baseCi = deps.baseCi;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Reads the persisted record. Another writer (J-05) is picked up here. */
  async load(): Promise<FactoryPause> {
    return (this.current = (await this.deps.state.get()).pause);
  }

  async paused(): Promise<boolean> {
    return (await this.load()).paused;
  }

  /** Asked before each factory dispatch. A tripped rule writes the Pause record. */
  async allow(job: Job): Promise<boolean> {
    const pause = await this.load();
    if (pause.paused || this.deps.ready?.(job, pause) === false) return false;
    const tripped = await this.tripped(job);
    if (tripped.length === 0) return true;
    await this.pause('budget', tripped.join('\n'));
    return false;
  }

  pause(source: NonNullable<FactoryPause['source']>, reason: string): Promise<void> {
    return this.writePause({ paused: true, reason, at: this.now(), source });
  }

  /** The caller must have confirmed presence (R5-4). `at` restarts the block streak. */
  resume(): Promise<void> {
    return this.writePause({ paused: false, reason: null, at: this.now(), source: 'user' });
  }

  recordSpend(usd: number): Promise<void> {
    if (!(usd > 0)) return Promise.resolve();
    return this.update((state) => {
      const day = dayFormat.format(this.now());
      const spent = state.spend.day === day ? state.spend.usd : 0;
      return { ...state, spend: { day, usd: spent + usd } };
    });
  }

  private async writePause(pause: FactoryPause): Promise<void> {
    await this.update((state) => ({ ...state, pause }));
    this.current = pause;
    this.deps.brain.recordFactoryPause(APP_IDENTITY, pause);
  }

  /** Serialized read-modify-write: pause and spend share one record. */
  private update(change: (state: FactoryState) => FactoryState): Promise<void> {
    const next = this.chain.then(async () =>
      this.deps.state.set(change(await this.deps.state.get()))
    );
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async tripped(job: Job): Promise<string[]> {
    const { brain } = this.deps;
    const budgets = await this.deps.budgets();
    const state = await this.deps.state.get();
    const freeGb = await this.deps.freeDiskGb();
    // Read after the awaits, so the counts are the ones the dispatch acts on.
    const jobs = brain.listJobs(APP_IDENTITY).filter(isFactoryJob);
    const today = dayFormat.format(this.now());
    const rules: string[] = [];

    const active = jobs.filter((j) => ['claimed', 'running', 'verifying'].includes(j.state));
    if (active.length >= budgets.maxConcurrentFactoryJobs) {
      rules.push(
        `${active.length} factory jobs running (limit ${budgets.maxConcurrentFactoryJobs})`
      );
    }

    const openPrs = jobs.filter(
      (j) => j.landing?.prNumber != null && !['landed', 'closed'].includes(j.landing.state)
    ).length;
    // A job whose pull request is already open adds none, so the cap never holds its repair.
    if (job.landing?.prNumber == null && openPrs >= budgets.maxOpenFactoryPrs) {
      rules.push(`${openPrs} factory pull requests open (limit ${budgets.maxOpenFactoryPrs})`);
    }

    const factoryIds = new Set(jobs.map((j) => j.id));
    const startedToday = new Set(
      brain
        .listRuns(APP_IDENTITY, { since: this.now() - 48 * 3_600_000 })
        .filter((r) => factoryIds.has(r.jobId) && dayFormat.format(r.startedAt) === today)
        .map((r) => r.jobId)
        .filter((id) => id !== job.id) // a second run is not a second job
    ).size;
    if (startedToday >= MAX_JOBS_PER_DAY) {
      rules.push(`${startedToday} factory jobs started today (limit ${MAX_JOBS_PER_DAY})`);
    }

    const spent = state.spend.day === today ? state.spend.usd : 0;
    if (spent >= budgets.maxUsdPerDay) {
      rules.push(`$${spent.toFixed(2)} spent today (limit $${budgets.maxUsdPerDay})`);
    }

    // ponytail: a job without a base branch is not checked; J-03 sets it on intake.
    if (PAUSE_ON_BASE_RED && job.repo && job.baseBranch) {
      if (this.baseCi?.get(job.repo, job.baseBranch) === 'red') {
        rules.push(`CI is red on ${job.repo} ${job.baseBranch}`);
      }
    }

    if (freeGb < MIN_FREE_DISK_GB) {
      rules.push(`${Math.floor(freeGb)} GB of free disk (minimum ${MIN_FREE_DISK_GB})`);
    }

    // Blocks since the last finished factory job or the last Resume. An interrupted job is
    // requeued, and its reason keeps it out if it is seen before that (R5-12).
    const lastDone = brain
      .listDone(APP_IDENTITY)
      .reduce((at, entry) => (factoryIds.has(entry.jobId) ? Math.max(at, entry.at) : at), 0);
    const since = Math.max(lastDone, state.pause.at ?? 0);
    const blocks = jobs.filter(
      (j) =>
        (j.state === 'blocked' || j.state === 'failed') &&
        j.requeueReason !== 'interrupted' &&
        j.updatedAt > since
    ).length;
    if (blocks >= PAUSE_AFTER_CONSECUTIVE_BLOCKS) {
      rules.push(`${blocks} factory jobs blocked in a row`);
    }
    return rules;
  }
}
