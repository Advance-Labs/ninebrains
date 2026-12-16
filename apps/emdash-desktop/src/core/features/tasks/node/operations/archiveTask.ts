import { ok, type Result } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import type { SharedHostWriteError } from '@core/primitives/shared-host/api';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';

export async function archiveTask(
  db: AppDb,
  catalogs: Pick<SharedCatalogResolver, 'forProject'>,
  taskSessionManager: Pick<
    TaskSessionManager,
    'forceRemoveTask' | 'teardownTask' | 'stopUnloadedTask'
  >,
  projectId: string,
  taskId: string,
  telemetry: Pick<TelemetryService, 'capture'>
): Promise<Result<void, SharedHostWriteError>> {
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
    .limit(1);
  if (!task) return ok(undefined);

  const catalog = await catalogs.forProject(task.projectId);
  if (!catalog.success) return catalog;
  if (catalog.data) {
    const archived = await catalog.data.updateTask(taskId, { archivedAt: Date.now() });
    if (!archived.success) return archived;
  }

  await db
    .update(tasks)
    .set({
      archivedAt: sql`CURRENT_TIMESTAMP`,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  appDbPokes.tasks.poke({ projectId, taskId });
  telemetry.capture('task_archived', { project_id: projectId, task_id: taskId });

  // Only the desktop where the user archives stops sessions; the others just see the new state.
  // The task may have been started on another computer and never opened on this one.
  if (catalog.data && task.workspaceId) {
    await taskSessionManager.stopUnloadedTask(taskId, task.workspaceId);
  }

  // 'archive' reaps the tmux session + agent process but keeps the worktree and the
  // persisted session id, so Restore can resume. Plain 'detach' would leak the tmux
  // session indefinitely (#2689).
  const teardownResult = await taskSessionManager.teardownTask(taskId, 'archive').catch((e) => {
    log.warn('archiveTask: teardown failed', { taskId, error: String(e) });
    return null;
  });

  if (teardownResult && !teardownResult.success) {
    log.warn('archiveTask: teardown failed', { taskId, error: teardownResult.error.message });
  }

  if (!teardownResult || !teardownResult.success) {
    await taskSessionManager.forceRemoveTask(
      taskId,
      'archiveTask continued after teardown failure'
    );
  }
  return ok(undefined);
}
