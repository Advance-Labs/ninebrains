import { ok, type Result } from '@emdash/shared';
import { eq, sql } from 'drizzle-orm';
import {
  writeSharedFirst,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import { mapTaskRowToTask } from '@core/features/tasks/api/node/utils/utils';
import type { SharedHostWriteError } from '@core/primitives/shared-host/api';
import type { Task } from '@core/primitives/tasks/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';

export async function restoreTask(
  db: AppDb,
  catalogs: Pick<SharedCatalogResolver, 'forProject'>,
  id: string
): Promise<Result<Task | undefined, SharedHostWriteError>> {
  const [row] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, id))
    .limit(1);
  if (!row) return ok(undefined);
  const shared = await writeSharedFirst(catalogs, row.projectId, (catalog) =>
    catalog.updateTask(id, { archivedAt: null })
  );
  if (!shared.success) return shared;

  const [updatedRow] = await db
    .update(tasks)
    .set({
      archivedAt: null,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(tasks.id, id))
    .returning();

  if (updatedRow) appDbPokes.tasks.poke({ projectId: updatedRow.projectId, taskId: id });
  return ok(updatedRow ? mapTaskRowToTask(updatedRow) : undefined);
}
