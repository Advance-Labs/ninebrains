/**
 * Software factory K-02: what main does around a factory job's gates, and after they pass.
 *
 * `prepare` gives the gates a clean checkout of the worker's HEAD and a base main fetched itself.
 * `land` writes one squash commit of main's own, scans it, pushes it from a main-owned repository
 * with the builder PAT and opens the draft PR. It implements the gate runner's `FactoryGates`.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Result } from '@emdash/shared';
import { ok } from '@emdash/shared';
import type { Brain, Identity, Job, JobLanding } from '@ninebrains/brain-core';
import { processGroups } from '@core/features/exec-runs/api/node/process-group';
import type { LandingError, LandingRepoStatus } from '../api';
import {
  canPush,
  checkBuilderCredential,
  upsertDraftPullRequest,
  type GitHubApiOptions,
} from './github-api';
import { openPushRepo, type LandingGitOptions, type PushRepo } from './landing-git';
import { findSecret } from './secret-scan';

const APP: Identity = { role: 'brain', brainId: 'app' };

export interface JobCheckout {
  path: string;
  commit: string;
  /** The worker repository's object store. */
  objects: string;
  dispose(): Promise<void>;
}

export interface LandingVerdict {
  headSha: string;
  baseSha: string;
  status: 'passed' | 'failed' | 'unverified';
  gates: ReadonlyArray<{ gateId: string; status: string; evidence: readonly unknown[] }>;
}

export interface FactoryLandingDeps {
  brain: Pick<Brain, 'getJob' | 'listJobs' | 'updateLanding'>;
  git: LandingGitOptions;
  github?: GitHubApiOptions;
  /**
   * A clean checkout of the worker's commit (default HEAD), uncommitted changes left out.
   * `review` checkouts are the reviewer's; `gate` checkouts are where gate commands run.
   */
  checkout(worktreePath: string, use: 'gate' | 'review', commit?: string): Promise<JobCheckout>;
  /** The project's GitHub token: the builder PAT. Read in main, handed only to git and GitHub. */
  builderToken(projectId: string): Promise<string | null>;
  /** Every secret the app holds, for the exact-match scan. */
  heldSecrets(): Promise<string[]>;
  now?: () => number;
}

export interface LandInput {
  job: Job;
  worktreePath: string;
  verdict: LandingVerdict;
  /** False once the job moved on or a STOP hit; checked again right before the push. */
  stillCurrent(): boolean;
}

const oneLine = (text: string) =>
  text
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/@(?=\w)/g, '@ ')
    .trim();

function pullRequestText(job: Job, landing: JobLanding, verdict: LandingVerdict) {
  const title = oneLine(job.title).slice(0, 72) || `Factory job ${job.id}`;
  const source = job.source?.url ?? job.source?.externalId ?? 'none';
  const evidence = verdict.gates.reduce((n, gate) => n + gate.evidence.length, 0);
  const body = [
    '## What you need to read in this PR',
    '',
    title,
    '',
    `- Job: ${job.id}`,
    `- Source: ${oneLine(source)}`,
    `- Verdict: ${verdict.status} on ${verdict.headSha} against ${verdict.baseSha}`,
    `- Evidence: ${evidence} item(s), kept on the desktop`,
    `- Gates: ${verdict.gates.map((g) => `${g.gateId} ${g.status}`).join(', ') || 'none ran'}`,
    `- Tier: ${landing.tier}`,
  ].join('\n');
  return { title, body, message: `${title}\n\nFactory job ${job.id}\n` };
}

export function createFactoryLanding(deps: FactoryLandingDeps) {
  const now = deps.now ?? Date.now;
  const github = deps.github ?? {};

  const landingOf = (job: Job): JobLanding => {
    if (!job.landing) throw new Error(`Job ${job.id} has no landing record.`);
    return job.landing;
  };
  const tokenFor = async (job: Job) => {
    const token = await deps.builderToken(job.projectId);
    if (!token) throw new Error('No GitHub builder token is configured for this project.');
    return token;
  };
  const pushRepo = async (job: Job, token: string, workerObjects: string): Promise<PushRepo> => {
    const landing = landingOf(job);
    return openPushRepo(deps.git, {
      repo: landing.repo,
      baseBranch: landing.baseBranch,
      jobId: job.id,
      token,
      workerObjects,
    });
  };
  // Re-read: a patch over the caller's copy would undo what was written after it was loaded.
  const write = (job: Job, patch: Partial<JobLanding>) =>
    deps.brain.updateLanding(APP, job.id, {
      ...landingOf(deps.brain.getJob(APP, job.id)),
      ...patch,
      updatedAt: now(),
    });

  async function publish({ job, worktreePath, verdict, stillCurrent }: LandInput): Promise<void> {
    const landing = landingOf(job);
    const { headSha, baseSha } = verdict;
    const assertCurrent = () => {
      processGroups.assertOpen('a factory push');
      if (!stillCurrent()) throw new Error('The job moved on before its push.');
    };
    assertCurrent();
    const token = await tokenFor(job);
    const identity = await checkBuilderCredential(github, token);
    const source = await deps.checkout(worktreePath, 'review', headSha);
    let repo: PushRepo | undefined;
    try {
      repo = await pushRepo(job, token, source.objects);
      await repo.assertOnBase(baseSha);
      const text = pullRequestText(job, landing, verdict);
      const sha = await repo.squash({ headSha, baseSha, message: text.message, ...identity });
      const found = findSecret(
        [
          ...(await repo.published(sha, baseSha)),
          Buffer.from(`${text.title}\n${text.body}`, 'utf8').toString('latin1'),
        ],
        [...(await deps.heldSecrets()), token]
      );
      if (found) throw new Error(`Refusing to push: the change or its PR text contains ${found}.`);
      await repo.assertOnBase(baseSha);
      assertCurrent();
      const branch = `factory/${job.id}`;
      await repo.push(sha, branch);
      // What main set, so a later sync can tell an edited PR body or base from its own (K-03).
      const records = join(deps.git.dir, 'records');
      await mkdir(records, { recursive: true });
      await writeFile(
        join(records, `${job.id}.json`),
        JSON.stringify({ sha, base: landing.baseBranch, title: text.title, body: text.body })
      );
      write(job, { lastFactoryPushSha: sha, reason: null });
      const prNumber = await upsertDraftPullRequest(github, token, {
        repo: landing.repo,
        head: branch,
        base: landing.baseBranch,
        title: text.title,
        body: text.body,
      });
      const unverified = verdict.status !== 'passed';
      write(job, {
        prNumber,
        state: unverified ? 'needs_human' : 'pr_open',
        reason: unverified ? 'The gates could not verify this change.' : null,
      });
    } finally {
      await repo?.dispose();
      await source.dispose();
    }
  }

  return {
    async prepare(job: Job, worktreePath: string) {
      const token = await tokenFor(job);
      const gate = await deps.checkout(worktreePath, 'gate');
      try {
        const repo = await pushRepo(job, token, gate.objects);
        let baseSha: string;
        let nothingCommitted: boolean;
        try {
          baseSha = await repo.mergeBase(gate.commit);
          nothingCommitted = (await repo.treeOf(gate.commit)) === (await repo.treeOf(baseSha));
        } finally {
          await repo.dispose();
        }
        return {
          worktreePath: gate.path,
          headSha: gate.commit,
          baseSha,
          nothingCommitted,
          prepareReviewCheckout: () => deps.checkout(worktreePath, 'review', gate.commit),
          dispose: () => gate.dispose(),
        };
      } catch (error) {
        await gate.dispose();
        throw error;
      }
    },

    /** Throws when nothing may be pushed; the landing then says why and waits for a human. */
    async land(input: LandInput): Promise<void> {
      try {
        await publish(input);
      } catch (error) {
        if (input.stillCurrent()) {
          write(input.job, {
            state: 'needs_human',
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    },

    async status(): Promise<Result<{ repos: LandingRepoStatus[] }, LandingError>> {
      const projects = new Map<string, string>();
      for (const job of deps.brain.listJobs(APP)) {
        if (job.landing) projects.set(job.landing.repo, job.projectId);
      }
      const covers = async (repo: string, projectId: string) => {
        const token = await deps.builderToken(projectId);
        if (!token) return false;
        await checkBuilderCredential(github, token);
        return canPush(github, token, repo);
      };
      const repos = await Promise.all(
        [...projects].map(async ([repo, projectId]) => ({
          repo,
          builderCredentialPresent: await covers(repo, projectId).catch(() => false),
        }))
      );
      return ok({ repos });
    },
  };
}
