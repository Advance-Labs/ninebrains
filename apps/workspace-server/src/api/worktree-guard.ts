import type { CatalogContract } from '@emdash/core/runtimes/catalog/api';
import {
  WORKTREE_IN_USE_STAGE,
  type DeleteWorktreeError,
  type DeleteWorktreeInput,
} from '@emdash/core/runtimes/workspace-registry/api';
import type { ContractClient } from '@emdash/wire/rpc';

/**
 * Keeps a worktree that a task on any computer uses. A desktop's copy of the catalog can be old,
 * for example after it deleted something while offline, so the host checks its own catalog before
 * any session stops. If the catalog cannot be read, the worktree stays.
 */
export async function refuseWorktreeInUse(
  catalog: ContractClient<CatalogContract>,
  input: DeleteWorktreeInput
): Promise<DeleteWorktreeError | null> {
  try {
    const { data } = await catalog.records.state(undefined, 'snapshot').snapshot();
    const user = Object.values(data.tasks).find(
      (task) => task.workspaceId === input.workspaceId && task.id !== input.exceptTaskId
    );
    if (!user) return null;
    return {
      type: 'remove-failed',
      stage: WORKTREE_IN_USE_STAGE,
      class: 'terminal',
      message: `The worktree was kept because the task "${user.name}" uses it.`,
    };
  } catch (error) {
    return {
      type: 'remove-failed',
      stage: 'catalog',
      class: 'transient',
      message: `The worktree was kept because the host could not check which tasks use it: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}
