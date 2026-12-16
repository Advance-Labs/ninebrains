import { log } from '@emdash/shared/logger';
import { eq, like } from 'drizzle-orm';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { kv, tasks } from '@core/services/app-db/node/schema';

const KEY_PREFIX = 'shared-catalog:unpublished-workspace:';

/**
 * Remembers, with the task's own insert, that its worktree is still being created. The host's
 * catalog may only name a worktree that exists, so the id is sent later; a row in the database
 * makes sure it is sent even if the app quits first.
 */
export function rememberUnpublishedWorkspace(tx: DrizzleTx, taskId: string): void {
  tx.insert(kv)
    .values({ key: `${KEY_PREFIX}${taskId}`, value: '1', updatedAt: Date.now() })
    .onConflictDoNothing()
    .run();
}

/** Tells the shared host which worktree a task got, once that worktree exists. */
export class WorkspaceLinkPublisher {
  private running: Promise<void> | null = null;
  private again = false;

  constructor(
    private readonly dependencies: {
      db: AppDb;
      catalogs: Pick<SharedCatalogResolver, 'forProject'>;
    }
  ) {}

  /**
   * Publishes what an earlier run left behind, then follows workspace changes. A reconnecting
   * host resyncs its workspaces, so this also covers creation that finished while disconnected.
   */
  start(): () => void {
    const subscription = appDbPokes.workspaces.subscription();
    const unsubscribe = subscription.subscribe(() => void this.publish());
    void this.publish();
    return unsubscribe;
  }

  publish(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    do {
      this.again = false;
      const pending = this.dependencies.db
        .select({ key: kv.key })
        .from(kv)
        .where(like(kv.key, `${KEY_PREFIX}%`))
        .all();
      for (const { key } of pending) {
        await this.publishOne(key.slice(KEY_PREFIX.length)).catch((error: unknown) => {
          log.warn('WorkspaceLinkPublisher: failed to publish a task workspace', { key, error });
        });
      }
    } while (this.again);
  }

  private async publishOne(taskId: string): Promise<void> {
    const { db, catalogs } = this.dependencies;
    const forget = () =>
      db
        .delete(kv)
        .where(eq(kv.key, `${KEY_PREFIX}${taskId}`))
        .run();
    const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task?.workspaceId) {
      forget();
      return;
    }
    const workspace = createWorkspaceRegistry(db).getLive(task.workspaceId);
    const exists =
      workspace?.observedStatus === 'present' ||
      workspace?.lastCreateOutcome?.status === 'succeeded';
    if (!exists) return;

    const catalog = await catalogs.forProject(task.projectId);
    // Offline: the marker stays, and the next workspace sync tries again.
    if (!catalog.success) return;
    if (catalog.data) {
      const updated = await catalog.data.updateTask(taskId, { workspaceId: task.workspaceId });
      if (!updated.success && updated.error.type === 'shared-host-unreachable') return;
    }
    forget();
  }
}
