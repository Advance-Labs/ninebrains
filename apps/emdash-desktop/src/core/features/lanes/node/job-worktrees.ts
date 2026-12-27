/**
 * Software factory K-01: one Task worktree per factory job, on branch `factory/<jobId>`.
 *
 * The Task id is derived from the job id, so a requeued job finds its worktree again and reaping
 * needs no stored mapping, also after a restart.
 */
import { createBoundExec, hardenGitExec } from '@emdash/core/services/exec/api';
import { err, ok } from '@emdash/shared';
import type { Brain, Identity } from '@ninebrains/brain-core';
import { MIN_FREE_DISK_GB } from '@core/features/brain/api/factory-budgets';
import type { JobWorktreeProvisioner } from '@core/features/landing/api';
import { bareRefName } from '@core/primitives/git/api/utils';
import { factoryTaskId as taskIdOf } from '../api/factory-task';
import type { LaneProjectsPort, LaneTasksPort } from './lane-ports';

const APP: Identity = { role: 'brain', brainId: 'app' };
const HELD = ['claimed', 'running', 'verifying', 'blocked'];

export interface JobWorktreesDeps {
  brain: Brain;
  projects: LaneProjectsPort;
  tasks: LaneTasksPort;
  freeDiskGb(): Promise<number>;
}

export interface JobWorktrees extends JobWorktreeProvisioner {
  /** Every live job worktree provisioned by this app run. */
  roots(): string[];
  pathOf(jobId: string): string | undefined;
  /** An already provisioned job's worktree, also after a restart. */
  reopen(jobId: string): Promise<string | undefined>;
  /** The factory job a lane slot holds right now, for the gates. */
  onLane(laneId: string): { projectId: string; worktreePath: string } | undefined;
}

/** The GitHub branch name of a project base such as `origin/main`; a local branch stays as is. */
async function plainBranch(cwd: string, ref: string): Promise<string> {
  const git = hardenGitExec(createBoundExec({ file: 'git', cwd }), 'app-write');
  return git.exec(['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`]).then(
    () => bareRefName(ref),
    () => ref
  );
}

export function createJobWorktrees(deps: JobWorktreesDeps): JobWorktrees {
  const { brain, tasks } = deps;
  const paths = new Map<string, string>();
  // Throws for a Task that does not exist yet.
  const open = async (taskId: string) => {
    try {
      const opened = await tasks.provision(taskId);
      return opened.success ? opened.data.path : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async provision(job) {
      // Only Claude runs are sandboxed with `failIfUnavailable`; the lane slot names the provider.
      const slot = job.laneId ? brain.store.getLane(job.laneId) : undefined;
      if (slot?.provider !== 'claude') return err('unsupported_provider');
      if (!job.repo) return err('failed');
      if ((await deps.freeDiskGb()) < MIN_FREE_DISK_GB) return err('disk_floor');
      const project = await deps.projects.get(job.projectId);
      if (!project || project.host !== 'local') return err('failed');

      const taskId = taskIdOf(job.id);
      const branch = `factory/${job.id}`;
      // Intake stores the branch as GitHub names it (`main`). Fork from the project's own ref for it
      // (`origin/main`): a local branch of that name can be behind or missing.
      const projectRef = project.baseRef ?? 'main';
      const baseBranch =
        job.baseBranch && job.baseBranch !== bareRefName(projectRef) ? job.baseBranch : projectRef;
      let path = await open(taskId);
      if (!path) {
        const created = await tasks.createWorktreeTask({
          taskId,
          projectId: job.projectId,
          name: `factory · ${job.title}`.slice(0, 80),
          branchName: branch,
          baseRef: baseBranch,
        });
        if (created.success) path = await open(taskId);
      }
      if (!path) return err('failed');
      paths.set(job.id, path);
      if (!job.landing) {
        brain.updateLanding(APP, job.id, {
          state: 'branch',
          tier: 'standard',
          repo: job.repo,
          branch,
          baseBranch: job.baseBranch ?? (await plainBranch(path, baseBranch)),
          prNumber: null,
          prHeadSha: null,
          ci: 'none',
          mergeable: null,
          lastFactoryPushSha: null,
          baseSyncSha: null,
          mergedSha: null,
          mergedHeadSha: null,
          mergedTreeMatches: null,
          mergedBy: null,
          mergedAt: null,
          reason: null,
          updatedAt: Date.now(),
        });
      }
      return ok({ taskId, worktreePath: path, branch });
    },

    async reap(jobId) {
      const job = brain.store.getJob(jobId);
      if (!job) return;
      // Deleting a Task that is already gone is a no-op.
      await tasks.deleteTask(job.projectId, taskIdOf(jobId), { deleteWorktree: true });
      paths.delete(jobId);
    },

    roots: () => [...paths.values()],
    pathOf: (jobId) => paths.get(jobId),
    reopen: (jobId) => open(taskIdOf(jobId)),
    onLane(laneId) {
      for (const [jobId, worktreePath] of paths) {
        const job = brain.store.getJob(jobId);
        if (job?.laneId === laneId && HELD.includes(job.state)) {
          return { projectId: job.projectId, worktreePath };
        }
      }
      return undefined;
    },
  };
}
