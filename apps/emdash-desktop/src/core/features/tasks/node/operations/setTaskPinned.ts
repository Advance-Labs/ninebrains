import { ok, type Result } from '@emdash/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  writeSharedFirst,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import type { SharedHostWriteError } from '@core/primitives/shared-host/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';

export async function setTaskPinned(
  db: AppDb,
  catalogs: Pick<SharedCatalogResolver, 'forProject'>,
  taskId: string,
  isPinned: boolean
): Promise<Result<void, SharedHostWriteError>> {
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
    .limit(1);
  if (!row) throw new Error(`Task not found: ${taskId}`);

  const shared = await writeSharedFirst(catalogs, row.projectId, (catalog) =>
    catalog.updateTask(taskId, { isPinned })
  );
  if (!shared.success) return shared;

  await db
    .update(tasks)
    .set({
      isPinned: isPinned ? 1 : 0,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  appDbPokes.tasks.poke({ projectId: row.projectId, taskId });
  return ok(undefined);
}
