import { eq } from 'drizzle-orm';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';
import {
  PendingCatalogWork,
  writePendingWork,
  type PendingWorkOutcome,
} from './pending-catalog-work';

const KEY_PREFIX = 'shared-catalog:unpublished-workspace:';

/**
 * Remembers, with the change to the task's own row, that the host does not know its worktree yet.
 * The host's catalog may only name a worktree that exists, so the id is sent later; a row in the
 * database makes sure it is sent even if the app quits first.
 */
export function rememberUnpublishedWorkspace(tx: DrizzleTx, taskId: string): void {
  writePendingWork(tx, `${KEY_PREFIX}${taskId}`);
}

/** Tells the shared host which worktree a task got, once that worktree exists. */
export class WorkspaceLinkPublisher {
  private readonly work: PendingCatalogWork;

  constructor(
    private readonly dependencies: {
      db: AppDb;
      catalogs: Pick<SharedCatalogResolver, 'forProject'>;
    }
  ) {
    this.work = new PendingCatalogWork({
      db: dependencies.db,
      keyPrefix: KEY_PREFIX,
      handle: (taskId) => this.publishOne(taskId),
    });
  }

  /**
   * Publishes what an earlier run left behind, then follows workspace changes. A reconnecting
   * host resyncs its workspaces, so this also covers creation that finished while disconnected.
   */
  start(): () => void {
    return this.work.start([(run) => appDbPokes.workspaces.subscription().subscribe(run)]);
  }

  publish(): Promise<void> {
    return this.work.run();
  }

  private async publishOne(taskId: string): Promise<PendingWorkOutcome> {
    const { db, catalogs } = this.dependencies;
    const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task?.workspaceId) return 'done';
    const workspace = createWorkspaceRegistry(db).getLive(task.workspaceId);
    const exists =
      workspace?.observedStatus === 'present' ||
      workspace?.lastCreateOutcome?.status === 'succeeded';
    if (!exists) return 'wait';

    const catalog = await catalogs.forProject(task.projectId);
    if (!catalog.success) return 'wait';
    if (!catalog.data) return 'done';
    const updated = await catalog.data.updateTask(taskId, { workspaceId: task.workspaceId });
    if (updated.success) return 'done';
    switch (updated.error.type) {
      case 'shared-host-deleted':
        return 'done';
      // The server only protects a worktree it knows a task for, so never give up on this one.
      case 'shared-host-unreachable':
      case 'shared-host-rejected':
        return 'retry';
    }
  }
}
