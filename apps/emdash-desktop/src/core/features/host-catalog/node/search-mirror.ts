import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  liveConversations,
} from '@core/features/conversations/api/node/registry';
import type { DrizzleTx } from '@core/services/app-db/node/db';
import { projects, tasks } from '@core/services/app-db/node/schema';

/*
 * Keeps the palette's `search_index` in step with tasks that change without a local task
 * operation, so without the events SearchService listens for. It indexes the branch only when
 * SearchService next sees the task; titles and issues are enough to find it until then.
 */

export function indexTasks(tx: DrizzleTx, taskIds: readonly string[]): void {
  if (taskIds.length === 0) return;
  const rows = tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(inArray(tasks.id, [...taskIds]), isNull(projects.deletedAt)))
    .all();
  for (const { task } of rows) {
    const indexed = tx.get<{ keywords: string } | undefined>(
      sql`SELECT keywords FROM search_index WHERE item_type = 'task' AND item_id = ${task.id}`
    );
    removeTaskFromIndex(tx, task.id);
    if (task.archivedAt !== null) continue;
    const keywords =
      indexed?.keywords ??
      [task.linkedIssue?.identifier, task.linkedIssue?.title].filter(Boolean).join(' ');
    tx.run(
      sql`INSERT INTO search_index(item_type, item_id, project_id, task_id, title, keywords)
          VALUES ('task', ${task.id}, ${task.projectId}, NULL, ${task.name}, ${keywords})`
    );
  }
}

function removeTaskFromIndex(tx: DrizzleTx, taskId: string): void {
  tx.run(sql`DELETE FROM search_index WHERE item_type = 'task' AND item_id = ${taskId}`);
}

export function removeProjectFromIndex(tx: DrizzleTx, projectId: string): void {
  tx.run(
    sql`DELETE FROM search_index
        WHERE project_id = ${projectId} OR (item_type = 'project' AND item_id = ${projectId})`
  );
}

/** Tasks and conversations only; the project row follows its `project:created` event. */
export function indexProject(tx: DrizzleTx, projectId: string): void {
  const taskIds = tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .all()
    .map((row) => row.id);
  indexTasks(tx, taskIds);
  const rows = tx
    .select({ id: conversations.id, taskId: conversations.taskId, title: conversations.title })
    .from(conversations)
    .where(and(eq(conversations.projectId, projectId), liveConversations()))
    .all();
  for (const row of rows) {
    tx.run(
      sql`INSERT INTO search_index(item_type, item_id, project_id, task_id, title, keywords)
          VALUES ('conversation', ${row.id}, ${projectId}, ${row.taskId}, ${row.title}, '')`
    );
  }
}
