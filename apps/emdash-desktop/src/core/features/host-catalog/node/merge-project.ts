import { eq, or, sql } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  createConversationRegistry,
} from '@core/features/conversations/api/node/registry';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import {
  automations,
  hostCatalogHiddenProjects,
  hostCatalogProjectMerges,
  hostCatalogRecords,
  notifications,
  projectRemotes,
  projects,
  projectSettings,
  tasks,
  terminals,
} from '@core/services/app-db/node/schema';

/**
 * Replaces a local project id with the host's id for the same repository, moving every row that
 * names it. Runs inside the caller's transaction. Nothing on the host or on disk changes, and a
 * running session keeps its own identity. View state lives in the mementos database, so the merge
 * row left behind asks for that half until it is done.
 */
export function mergeProject(
  db: AppDb,
  tx: DrizzleTx,
  fromId: string,
  toId: string,
  now: number
): void {
  if (fromId === toId) return;
  const from = tx.select().from(projects).where(eq(projects.id, fromId)).get();
  if (!from) return;
  const existing = tx.select().from(projects).where(eq(projects.id, toId)).get();
  if (!existing) {
    // The repository binding follows once the old row is gone: live projects are unique on it.
    tx.insert(projects)
      .values({ ...from, id: toId, repositoryWorkspaceId: null })
      .run();
  }

  moveSettings(tx, fromId, toId);
  for (const remote of tx
    .select()
    .from(projectRemotes)
    .where(eq(projectRemotes.projectId, fromId))
    .all()) {
    tx.insert(projectRemotes)
      .values({ ...remote, projectId: toId })
      .onConflictDoNothing()
      .run();
  }
  tx.update(tasks).set({ projectId: toId }).where(eq(tasks.projectId, fromId)).run();
  tx.update(terminals).set({ projectId: toId }).where(eq(terminals.projectId, fromId)).run();
  tx.update(automations)
    .set({ projectId: toId, revision: sql`${automations.revision} + 1`, updatedAt: now })
    .where(eq(automations.projectId, fromId))
    .run();
  const registry = createConversationRegistry(db);
  for (const { id } of tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.projectId, fromId))
    .all()) {
    registry.annotate(id, { projectId: toId }, tx);
  }
  moveNotifications(tx, fromId, toId);
  tx.run(sql`UPDATE search_index SET project_id = ${toId} WHERE project_id = ${fromId}`);
  tx.run(sql`DELETE FROM search_index WHERE item_type = 'project' AND item_id = ${fromId}`);

  const stillHidden = moveHidden(tx, fromId, toId, existing !== undefined);
  tx.delete(hostCatalogRecords)
    .where(
      sql`${hostCatalogRecords.kind} = 'project' AND ${hostCatalogRecords.recordId} = ${fromId}`
    )
    .run();
  tx.delete(projects).where(eq(projects.id, fromId)).run();
  tx.update(projects)
    .set({
      repositoryWorkspaceId: from.repositoryWorkspaceId,
      baseRef: existing?.baseRef ?? from.baseRef,
      ...(stillHidden ? {} : { deletedAt: null }),
    })
    .where(eq(projects.id, toId))
    .run();

  tx.insert(hostCatalogProjectMerges)
    .values({ oldProjectId: fromId, newProjectId: toId, mergedAt: now })
    .onConflictDoUpdate({
      target: hostCatalogProjectMerges.oldProjectId,
      set: { newProjectId: toId, mergedAt: now, viewStateMovedAt: null },
    })
    .run();
  // A merge back to an earlier id would otherwise send readers around a loop.
  tx.delete(hostCatalogProjectMerges).where(eq(hostCatalogProjectMerges.oldProjectId, toId)).run();
}

function moveSettings(tx: DrizzleTx, fromId: string, toId: string): void {
  const rows = tx
    .select()
    .from(projectSettings)
    .where(or(eq(projectSettings.projectId, fromId), eq(projectSettings.projectId, toId)))
    .all();
  const source = rows.find((row) => row.projectId === fromId);
  if (!source) return;
  const target = rows.find((row) => row.projectId === toId);
  if (!target) {
    tx.update(projectSettings)
      .set({ projectId: toId })
      .where(eq(projectSettings.projectId, fromId))
      .run();
    return;
  }
  tx.update(projectSettings)
    .set({
      baseProjectSettingsJson: mergeSettingsJson(
        target.baseProjectSettingsJson,
        source.baseProjectSettingsJson
      ),
      shareableProjectSettingsJson: mergeSettingsJson(
        target.shareableProjectSettingsJson,
        source.shareableProjectSettingsJson
      ),
      legacyConfigMigratedAt: target.legacyConfigMigratedAt ?? source.legacyConfigMigratedAt,
    })
    .where(eq(projectSettings.projectId, toId))
    .run();
}

/** The surviving project's explicit values win; scripts merge by verb. */
function mergeSettingsJson(target: string, source: string): string {
  const winner = parseObject(target);
  const loser = parseObject(source);
  if (!winner) return loser ? source : target;
  if (!loser) return target;
  const merged = { ...loser, ...winner };
  if (isObject(winner.scripts) && isObject(loser.scripts)) {
    merged.scripts = { ...loser.scripts, ...winner.scripts };
  }
  return JSON.stringify(merged);
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function moveNotifications(tx: DrizzleTx, fromId: string, toId: string): void {
  for (const row of tx.select().from(notifications).all()) {
    if (!row.payload) continue;
    const { target, source } = row.payload;
    const nextTarget =
      target.kind === 'task' && target.projectId === fromId
        ? { ...target, projectId: toId }
        : target;
    const nextSource =
      source.kind === 'conversation' && source.projectId === fromId
        ? { ...source, projectId: toId }
        : source;
    if (nextTarget === target && nextSource === source) continue;
    tx.update(notifications)
      .set({ payload: { ...row.payload, target: nextTarget, source: nextSource } })
      .where(eq(notifications.id, row.id))
      .run();
  }
}

/** A project shown under either id stays shown. Returns whether the survivor is hidden. */
function moveHidden(tx: DrizzleTx, fromId: string, toId: string, targetExisted: boolean): boolean {
  const read = (id: string) =>
    tx
      .select()
      .from(hostCatalogHiddenProjects)
      .where(eq(hostCatalogHiddenProjects.projectId, id))
      .get();
  const from = read(fromId);
  const to = read(toId);
  tx.delete(hostCatalogHiddenProjects)
    .where(
      or(
        eq(hostCatalogHiddenProjects.projectId, fromId),
        eq(hostCatalogHiddenProjects.projectId, toId)
      )
    )
    .run();
  if (!from || (targetExisted && !to)) return false;
  tx.insert(hostCatalogHiddenProjects)
    .values({ ...from, projectId: toId })
    .run();
  return true;
}
