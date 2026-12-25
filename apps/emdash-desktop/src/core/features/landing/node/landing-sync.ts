/**
 * Software factory K-03: what happens to a factory PR after K-02 opened it. Polls PR sync, moves
 * `Job.landing`, requeues on red CI or a conflict, and records merges made in the GitHub UI. The
 * PR head and base are fetched by main itself; nothing here merges. A redo that has to merge the
 * base gets it copied into its repository first: the worker cannot fetch.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { classify, createFence, landingTiers } from '@emdash/gates-core';
import type { Result } from '@emdash/shared';
import {
  HELD_STATES,
  type Brain,
  type Identity,
  type Job,
  type JobLanding,
} from '@ninebrains/brain-core';
import type {
  PullRequest,
  PullRequestCheck,
  PullRequestsRuntimeClient,
} from '@core/services/pull-requests/api';
import { SPEC_CHANGED, type BaseCiStatus } from '../api';
import {
  checkBuilderCredential,
  markReadyForReview,
  readBranchCi,
  readJobLogTail,
  readMerge,
  type GitHubApiOptions,
} from './github-api';
import { openSyncRepo, type LandingGitOptions, type SyncRepo } from './landing-git';

const APP: Identity = { role: 'brain', brainId: 'app' };
const POLL_MS = 60_000;
const LOG_TAIL = 1_500;
const FAILED = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'];
const FOREIGN = 'The PR head was pushed by someone other than the factory.';

/** Reads only: PR writes use the builder PAT, whatever account sync runs as. */
export type PullRequestReads = Pick<
  PullRequestsRuntimeClient,
  'registerRepository' | 'syncSingle' | 'syncChecks' | 'getPullRequestByUrl'
>;

export interface LandingSyncDeps {
  brain: Pick<Brain, 'getJob' | 'listJobs' | 'updateLanding' | 'requeueFactoryJob' | 'blockJob'>;
  git: LandingGitOptions;
  github?: GitHubApiOptions;
  builderToken(projectId: string): Promise<string | null>;
  /** The object store of the job's worktree. */
  workerObjects(jobId: string): Promise<string>;
  pullRequests: PullRequestReads;
  onError(context: string, error: unknown): void;
  now?: () => number;
}

function unwrap<T>(result: Result<T, { type: string }>): T {
  if (!result.success) throw new Error(`Pull request sync failed: ${result.error.type}`);
  return result.data;
}

/** CI as `ready` needs it: nothing still running, and at least one check that really passed. */
function ciOf(checks: PullRequestCheck[]): { ci: JobLanding['ci']; failed: PullRequestCheck[] } {
  if (checks.length === 0) return { ci: 'none', failed: [] };
  if (checks.some((c) => c.status !== 'COMPLETED')) return { ci: 'pending', failed: [] };
  const failed = checks.filter((c) => FAILED.includes(c.conclusion ?? ''));
  // Before the cancelled ones: a fail-fast matrix cancels the siblings of the leg that failed.
  if (failed.length) return { ci: 'red', failed };
  // A cancelled or stale run says nothing either way.
  if (checks.some((c) => c.conclusion === 'CANCELLED' || c.conclusion === 'STALE')) {
    return { ci: 'pending', failed };
  }
  return { ci: checks.some((c) => c.conclusion === 'SUCCESS') ? 'green' : 'none', failed };
}

function mergeableOf(pr: PullRequest): boolean | null {
  if (pr.mergeableStatus === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return false;
  return pr.mergeableStatus === 'MERGEABLE' ? true : null;
}

export function createLandingSync(deps: LandingSyncDeps) {
  const now = deps.now ?? Date.now;
  const github = deps.github ?? {};
  const baseStatus = new Map<string, ReturnType<BaseCiStatus['get']>>();

  const write = (jobId: string, patch: Partial<JobLanding>) => {
    const { landing } = deps.brain.getJob(APP, jobId);
    if (!landing) return;
    const next = { ...landing, ...patch };
    // An unchanged poll writes nothing, so it raises no job event.
    if (JSON.stringify(next) === JSON.stringify(landing)) return;
    deps.brain.updateLanding(APP, jobId, { ...next, updatedAt: now() });
  };

  const syncPr = async (landing: JobLanding): Promise<PullRequest> => {
    const repositoryUrl = `https://github.com/${landing.repo}`;
    const client = deps.pullRequests;
    unwrap(await client.registerRepository({ repositoryUrl }));
    const { pr } = unwrap(await client.syncSingle({ repositoryUrl, number: landing.prNumber! }));
    unwrap(
      await client.syncChecks({
        repositoryUrl,
        pullRequestUrl: pr.url,
        headRefOid: pr.headRefOid,
      })
    );
    const synced = unwrap(await client.getPullRequestByUrl({ repositoryUrl, url: pr.url })).pr;
    return synced ?? pr;
  };

  /** What K-02 wrote down when it pushed, to tell an edited body or base from main's own. */
  const recordOf = async (jobId: string): Promise<{ base?: string; body?: string }> => {
    try {
      return JSON.parse(await readFile(join(deps.git.dir, 'records', `${jobId}.json`), 'utf8'));
    } catch {
      return {};
    }
  };

  /**
   * `verified`: main's push, or an exact base merge on top of it. `regate`: a clean base merge the
   * base has moved past. Anything else came from someone else.
   */
  async function judgeHead(
    repo: SyncRepo,
    pushed: string,
    verifiedBase: string | undefined
  ): Promise<'verified' | 'regate' | 'foreign'> {
    const head = repo.head!;
    if (head === pushed) return 'verified';
    const [first, second, ...rest] = await repo.parents(head);
    if (first !== pushed || !second || rest.length) return 'foreign';
    if (!(await repo.isAncestor(second, repo.baseTip))) return 'foreign';
    if (!(await repo.isMergeOf(head, second, pushed))) return 'foreign';
    const carries =
      second === repo.baseTip &&
      verifiedBase !== undefined &&
      (await repo.isAncestor(verifiedBase, second));
    return carries ? 'verified' : 'regate';
  }

  async function ciFeedback(
    token: string,
    repo: string,
    failed: PullRequestCheck[]
  ): Promise<string> {
    const names = failed.map((c) => c.name).join(', ');
    const job = failed
      .map((c) => /\/actions\/runs\/\d+\/job\/(\d+)/.exec(c.detailsUrl ?? '')?.[1])
      .find(Boolean);
    // Without Actions read the names are all there is.
    const tail = job
      ? await readJobLogTail(github, token, repo, job, LOG_TAIL).catch(() => '')
      : '';
    // eslint-disable-next-line no-control-regex
    const clean = tail.replace(/\u001b\[[0-9;]*m/g, '').trim();
    // SEC-53: check names and logs are anyone's text. Cut before wrapping, so the fence closes.
    const fence = createFence();
    const quoted = [names.slice(0, 500), clean].filter(Boolean).join('\n');
    return ['CI failed.', fence.preamble, fence.wrap('CI-LOG', quoted)].join('\n');
  }

  function requeue(job: Job, reason: 'ci_red' | 'regate', feedback: string): void {
    const after = deps.brain.requeueFactoryJob(APP, job.id, reason, feedback);
    // At the attempt limit the Brain leaves the job done and hands the landing to a human.
    if (after.state !== 'done') write(job.id, { state: 'branch', reason: feedback });
  }

  async function landed(job: Job, landing: JobLanding, token: string): Promise<void> {
    const merge = await readMerge(github, token, landing.repo, landing.prNumber!);
    const repo = await openSyncRepo(deps.git, {
      repo: landing.repo,
      baseBranch: landing.baseBranch,
      jobId: job.id,
      token,
      withHead: false,
    });
    // False too when the merge went to another branch, so it is not on the fetched base.
    let matches = false;
    if (await repo.isAncestor(merge.mergeSha, repo.baseTip)) {
      const [parent] = await repo.parents(merge.mergeSha);
      matches = await repo.isMergeOf(merge.mergeSha, parent!, landing.lastFactoryPushSha!);
    }
    stop(job.id, 'merged');
    write(job.id, {
      state: 'landed',
      baseSyncSha: repo.baseTip,
      mergedSha: merge.mergeSha,
      mergedHeadSha: merge.headSha,
      mergedTreeMatches: matches,
      mergedBy: merge.mergedBy,
      mergedAt: merge.mergedAt,
      reason: null,
    });
  }

  /** A PR that ended while its job was being redone leaves nothing to do. */
  function stop(jobId: string, how: 'merged' | 'closed'): void {
    const { state } = deps.brain.getJob(APP, jobId);
    if (state !== 'ready' && !HELD_STATES.includes(state)) return;
    deps.brain.blockJob(APP, jobId, `The job's PR was ${how} while it was being redone.`);
  }

  async function syncJob(jobId: string): Promise<void> {
    const before = deps.brain.getJob(APP, jobId);
    const landing = before.landing!;
    const token = await deps.builderToken(before.projectId);
    if (!token) throw new Error('No GitHub builder token is configured for this project.');
    const pr = await syncPr(landing);

    if (pr.status === 'merged') return landed(before, landing, token);
    if (pr.status === 'closed') {
      stop(jobId, 'closed');
      return write(jobId, { state: 'closed', prHeadSha: pr.headRefOid, reason: null });
    }
    // A job being redone gets a new push; until then there is nothing to judge.
    if (before.state !== 'done') return;

    const repo = await openSyncRepo(deps.git, {
      repo: landing.repo,
      baseBranch: landing.baseBranch,
      jobId,
      token,
      withHead: true,
    });
    // PR sync has not caught up with the branch yet.
    if (repo.head !== pr.headRefOid) return;
    const record = await recordOf(jobId);
    const pushed = landing.lastFactoryPushSha!;
    const verification = before.result?.verification;
    // A base merge accepted earlier stays verified when the base moves on: nothing was pushed.
    const accepted =
      (landing.state === 'ready' || landing.state === 'ci_pending') &&
      repo.head === landing.prHeadSha;
    const head = accepted ? 'verified' : await judgeHead(repo, pushed, verification?.baseSha);
    const { ci, failed } = ciOf(pr.checks.filter((c) => c.commitSha === pr.headRefOid));
    const mergeable = mergeableOf(pr);
    const [parent] = await repo.parents(pushed);
    const edited =
      record.body !== undefined && (pr.description ?? '').replace(/\r\n/g, '\n') !== record.body
        ? 'The PR body was edited outside the factory; do not trust it.'
        : null;

    // The job may have moved while GitHub and git were being asked.
    const job = deps.brain.getJob(APP, jobId);
    if (job.state !== 'done' || job.landing?.lastFactoryPushSha !== pushed) return;
    const last = job.landing;
    const facts: Partial<JobLanding> = {
      tier: classify(await repo.changedPaths(parent!, pushed), landingTiers),
      prHeadSha: pr.headRefOid,
      ci,
      mergeable,
      baseSyncSha: repo.baseTip,
    };
    const hand = (reason: string | null) =>
      write(jobId, { ...facts, state: 'needs_human', reason });

    // Intake withdrew the approval: no redo, no un-draft, until a maintainer trusts it again.
    if (job.source?.trusted === false) return hand(SPEC_CHANGED);
    if (head === 'foreign') return hand(FOREIGN);
    if (pr.baseRefName !== (record.base ?? last.baseBranch)) {
      return hand('The PR base branch was changed outside the factory.');
    }
    /** False, with the landing handed to a human, when the redo cannot be given the base. */
    const handOverBase = async (): Promise<boolean> => {
      try {
        await repo.handOver(await deps.workerObjects(jobId), repo.baseTip, verification?.baseSha);
        return true;
      } catch (error) {
        deps.onError(`landing: base hand-over for ${jobId}`, error);
        hand(`The new ${last.baseBranch} could not be copied into the job's repository.`);
        return false;
      }
    };
    if (head === 'regate') {
      if (!(await handOverBase())) return;
      requeue(
        job,
        'regate',
        `The PR branch was updated from ${last.baseBranch}. Merge ${repo.baseTip} into your branch.`
      );
      // After the requeue: an unverified head must never be left on a `ready` landing.
      return write(jobId, facts);
    }
    if (!verification?.verified) return hand('The gates could not verify this change.');
    if (ci === 'red' || mergeable === false) {
      // Already handed over for this head at the attempt limit.
      const seen =
        last.state === 'needs_human' &&
        last.prHeadSha === pr.headRefOid &&
        (last.ci === 'red' || last.mergeable === false);
      if (seen) return write(jobId, facts);
      const feedback =
        mergeable === false
          ? `The PR conflicts with ${last.baseBranch} at ${repo.baseTip}. Merge it in and resolve.`
          : await ciFeedback(token, last.repo, failed);
      if (mergeable === false && !(await handOverBase())) return;
      write(jobId, facts);
      // A conflict counts as a failed attempt too, or an unresolved one would loop for ever.
      // At the limit the Brain hands the landing to a human instead.
      return requeue(deps.brain.getJob(APP, jobId), 'ci_red', feedback);
    }
    if (ci === 'green' && mergeable === true) {
      if (pr.isDraft) {
        await checkBuilderCredential(github, token);
        await markReadyForReview(github, token, last.repo, last.prNumber!);
      }
      return write(jobId, { ...facts, state: 'ready', reason: edited });
    }
    return write(jobId, { ...facts, state: 'ci_pending', reason: edited });
  }

  type Base = { projectId: string; repo: string; baseBranch: string };
  const keyOf = ({ repo, baseBranch }: Base) => `${repo}#${baseBranch}`;

  async function readBase(base: Base): Promise<void> {
    const key = keyOf(base);
    try {
      const token = await deps.builderToken(base.projectId);
      baseStatus.set(
        key,
        token ? await readBranchCi(github, token, base.repo, base.baseBranch) : 'unknown'
      );
    } catch (error) {
      baseStatus.set(key, 'unknown');
      deps.onError(`landing: base CI of ${key}`, error);
    }
  }

  const baseReads = new Set<string>();
  /**
   * Whether the job's base CI was read at least once; if not, starts the read. A failed read counts:
   * the base is then `unknown`, as after a failed poll.
   */
  function baseRead(job: Pick<Job, 'projectId' | 'repo' | 'baseBranch'>): boolean {
    const { projectId, repo, baseBranch } = job;
    if (!repo || !baseBranch) return true;
    const base = { projectId, repo, baseBranch };
    const key = keyOf(base);
    if (baseStatus.has(key)) return true;
    if (!baseReads.has(key)) {
      baseReads.add(key);
      void readBase(base).finally(() => baseReads.delete(key));
    }
    return false;
  }

  async function syncBaseCi(jobs: Job[]): Promise<void> {
    const branches = new Map<string, Base>();
    for (const { projectId, landing, source, state, ...job } of jobs) {
      // A job waiting to start counts too: the dispatcher asks about its base before it has a PR.
      const { repo, baseBranch } = landing ?? (source && state === 'ready' ? job : {});
      if (repo && baseBranch)
        branches.set(keyOf({ projectId, repo, baseBranch }), { projectId, repo, baseBranch });
    }
    // Nobody refreshes these any more: the next job on such a base must read it again.
    for (const key of baseStatus.keys()) if (!branches.has(key)) baseStatus.delete(key);
    for (const base of branches.values()) await readBase(base);
  }

  let running: Promise<void> | undefined;
  async function pollOnce(): Promise<void> {
    const jobs = deps.brain.listJobs(APP);
    await syncBaseCi(jobs);
    for (const job of jobs) {
      if (!job.landing) continue;
      const { state, prNumber, lastFactoryPushSha } = job.landing;
      if (state === 'landed' || state === 'closed') continue;
      if (prNumber === null || lastFactoryPushSha === null) continue;
      try {
        await syncJob(job.id);
      } catch (error) {
        deps.onError(`landing: sync of ${job.id}`, error);
      }
    }
  }
  /** One pass over every open factory PR; a call during a pass joins it. */
  const poll = () => (running ??= pollOnce().finally(() => (running = undefined)));

  return {
    poll,
    /** J-02 reads this to pause on a red base. */
    baseCi: {
      get: (repo, branch) => baseStatus.get(`${repo}#${branch}`) ?? 'unknown',
    } satisfies BaseCiStatus,
    /** The budget gate holds a job until this is true. */
    baseRead,
    /** Polls now and every minute until the returned function is called. */
    start(): () => void {
      const tick = () =>
        void poll().catch((error: unknown) => deps.onError('landing: poll failed', error));
      tick();
      const timer = setInterval(tick, POLL_MS);
      return () => clearInterval(timer);
    },
  };
}

export type LandingSync = ReturnType<typeof createLandingSync>;
