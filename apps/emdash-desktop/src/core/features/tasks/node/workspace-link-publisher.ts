import { log } from '@emdash/shared/logger';
import { eq, like } from 'drizzle-orm';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { kv, tasks, type WorkspaceInsert } from '@core/services/app-db/node/schema';
import {
  PendingCatalogWork,
  writePendingWork,
  type PendingWorkOutcome,
} from './pending-catalog-work';

const KEY_PREFIX = 'shared-catalog:unpublished-workspace:';
const PLANNED_PREFIX = 'shared-catalog:planned-worktree:';

/**
 * Remembers, with the change to the task's own row, that the host does not know its worktree yet.
 * The host's catalog may only name a worktree that exists, so the id is sent later; a row in the
 * database makes sure it is sent even if the app quits first.
 */
export function rememberUnpublishedWorkspace(tx: DrizzleTx, taskId: string): void {
  writePendingWork(tx, `${KEY_PREFIX}${taskId}`);
}

/**
 * Keeps the worktree planned for a task whose creation the host did not confirm. The host's copy of
 * the task cannot name a worktree that does not exist yet, so without this it would arrive here as
 * a task that cannot be opened. If the host never got the task, this is never used.
 */
export function rememberPlannedWorktree(
  db: Pick<AppDb, 'insert'>,
  taskId: string,
  worktree: WorkspaceInsert
): void {
  writePendingWork(db, `${PLANNED_PREFIX}${taskId}`, JSON.stringify(worktree));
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
    this.attachPlannedWorktrees();
    const stopTasks = appDbPokes.tasks
      .subscription()
      .subscribe(() => this.attachPlannedWorktrees());
    const stopWork = this.work.start([
      (run) => appDbPokes.workspaces.subscription().subscribe(run),
    ]);
    return () => {
      stopTasks();
      stopWork();
    };
  }

  publish(): Promise<void> {
    return this.work.run();
  }

  /**
   * Gives tasks that have arrived meanwhile their planned worktree. Opening the task creates it.
   * Synchronous, so that a task list read after the same poke already shows it.
   */
  private attachPlannedWorktrees(): void {
    const { db } = this.dependencies;
    const planned = db
      .select()
      .from(kv)
      .where(like(kv.key, `${PLANNED_PREFIX}%`))
      .all();
    for (const { key, value } of planned) {
      const taskId = key.slice(PLANNED_PREFIX.length);
      const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) continue;
      try {
        db.transaction((tx) => {
          tx.delete(kv).where(eq(kv.key, key)).run();
          if (task.workspaceId || task.deletedAt) return;
          const worktree = JSON.parse(value) as WorkspaceInsert;
          const { id } = createWorkspaceRegistry(db).recordCreationIntent(worktree, tx);
          tx.update(tasks).set({ workspaceId: id }).where(eq(tasks.id, taskId)).run();
          rememberUnpublishedWorkspace(tx, taskId);
        });
      } catch (error) {
        // Another worktree took the path. Trying again would not change that.
        log.warn('WorkspaceLinkPublisher: could not attach a planned worktree', { taskId, error });
        db.delete(kv).where(eq(kv.key, key)).run();
      }
    }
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
