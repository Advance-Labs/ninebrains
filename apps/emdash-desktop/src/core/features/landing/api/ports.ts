/** Desktop-side factory ports (software-factory contracts §3.7). K implements both. */
import { ok, type Result } from '@emdash/shared';
import type { Job } from '@ninebrains/brain-core';

export interface ProvisionedJobWorktree {
  taskId: string;
  worktreePath: string;
  branch: string;
}

/** K implements, J calls. */
export interface JobWorktreeProvisioner {
  provision(
    job: Job
  ): Promise<Result<ProvisionedJobWorktree, 'unsupported_provider' | 'disk_floor' | 'failed'>>;
  reap(jobId: string): Promise<void>;
}

/** K implements from synced PR data, J-02 reads. */
export interface BaseCiStatus {
  get(repo: string, branch: string): 'green' | 'red' | 'pending' | 'unknown';
}

export function createFakeJobWorktreeProvisioner(): JobWorktreeProvisioner & {
  /** Job ids with a live fake worktree. */
  readonly live: ReadonlySet<string>;
} {
  const live = new Set<string>();
  return {
    live,
    provision: async (job) => {
      live.add(job.id);
      return ok({
        taskId: `task-${job.id}`,
        worktreePath: `/fake/worktrees/${job.id}`,
        branch: `factory/${job.id}`,
      });
    },
    reap: async (jobId) => {
      live.delete(jobId);
    },
  };
}

/** `statuses` is keyed by `<repo>#<branch>`; anything else is `unknown`. */
export function createFakeBaseCiStatus(
  statuses: Record<string, ReturnType<BaseCiStatus['get']>> = {}
): BaseCiStatus {
  return { get: (repo, branch) => statuses[`${repo}#${branch}`] ?? 'unknown' };
}
