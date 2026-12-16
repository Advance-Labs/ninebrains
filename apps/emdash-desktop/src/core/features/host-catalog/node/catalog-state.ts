import type {
  CatalogKind,
  CatalogRecordRef,
  CatalogSnapshot,
} from '@emdash/core/runtimes/catalog/api';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import {
  hostCatalogHiddenProjects,
  hostCatalogProjectMerges,
  hostCatalogRecords,
  hostCatalogState,
} from '@core/services/app-db/node/schema';

type Source = AppDb | DrizzleTx;

export type HostCatalogStateRow = typeof hostCatalogState.$inferSelect;

/** What the host has shown us and its snapshot no longer has, except what `isHeld` excludes. */
export function missingRecords(
  seen: SeenRecords,
  snapshot: CatalogSnapshot,
  isHeld: (kind: CatalogKind, id: string) => boolean
): SeenRecords {
  const missing = (kind: CatalogKind, present: object) =>
    new Set([...seen[kind]].filter((id) => !Object.hasOwn(present, id) && !isHeld(kind, id)));
  return {
    project: missing('project', snapshot.projects),
    task: missing('task', snapshot.tasks),
    terminal: missing('terminal', snapshot.terminals),
    'conversation-link': missing('conversation-link', snapshot.conversationLinks),
  };
}

/** Ids by kind. A plain `kind:id` set would do, but reads here are always per kind. */
export type SeenRecords = Record<CatalogKind, Set<string>>;

export function readHostState(source: Source, connectionId: string) {
  return source
    .select()
    .from(hostCatalogState)
    .where(eq(hostCatalogState.sshConnectionId, connectionId))
    .get();
}

export function isImportFinished(source: Source, connectionId: string, hostId: string): boolean {
  const state = readHostState(source, connectionId);
  return state !== undefined && state.hostId === hostId && state.importedAt !== null;
}

export function markImportFinished(
  tx: DrizzleTx,
  connectionId: string,
  hostId: string,
  importedAt: number
): void {
  tx.insert(hostCatalogState)
    .values({ sshConnectionId: connectionId, hostId, importedAt })
    .onConflictDoUpdate({
      target: hostCatalogState.sshConnectionId,
      set: { hostId, importedAt },
    })
    .run();
}

/** Remembers the host our rows go to. From now on it counts as shared, even while offline. */
export function markImportStarted(tx: DrizzleTx, connectionId: string, hostId: string): void {
  tx.insert(hostCatalogState)
    .values({ sshConnectionId: connectionId, hostId, importedAt: null })
    .onConflictDoUpdate({
      target: hostCatalogState.sshConnectionId,
      set: { hostId, importedAt: null },
    })
    .run();
}

/** Asks for another import on the next connection. Forgets nothing else. */
export function markImportNeeded(source: Source, connectionId: string): void {
  source
    .update(hostCatalogState)
    .set({ importedAt: null })
    .where(eq(hostCatalogState.sshConnectionId, connectionId))
    .run();
}

/** A replaced host has seen nothing from us, so none of our rows may count as deleted there. */
export function forgetSeenRecords(tx: DrizzleTx, connectionId: string): void {
  tx.delete(hostCatalogRecords).where(eq(hostCatalogRecords.sshConnectionId, connectionId)).run();
}

export function readSeenRecords(source: Source, connectionId: string): SeenRecords {
  const seen: SeenRecords = {
    project: new Set(),
    task: new Set(),
    terminal: new Set(),
    'conversation-link': new Set(),
  };
  const rows = source
    .select({ kind: hostCatalogRecords.kind, id: hostCatalogRecords.recordId })
    .from(hostCatalogRecords)
    .where(eq(hostCatalogRecords.sshConnectionId, connectionId))
    .all();
  for (const { kind, id } of rows) seen[kind].add(id);
  return seen;
}

export function addSeenRecords(
  tx: DrizzleTx,
  connectionId: string,
  refs: readonly CatalogRecordRef[]
): void {
  for (const { kind, id } of refs) {
    tx.insert(hostCatalogRecords)
      .values({ sshConnectionId: connectionId, kind, recordId: id })
      .onConflictDoNothing()
      .run();
  }
}

export function removeSeenRecords(
  tx: DrizzleTx,
  connectionId: string,
  refs: readonly CatalogRecordRef[]
): void {
  for (const { kind, id } of refs) {
    tx.delete(hostCatalogRecords)
      .where(
        and(
          eq(hostCatalogRecords.sshConnectionId, connectionId),
          eq(hostCatalogRecords.kind, kind),
          eq(hostCatalogRecords.recordId, id)
        )
      )
      .run();
  }
}

export function snapshotRefs(snapshot: CatalogSnapshot): CatalogRecordRef[] {
  const refs = (kind: CatalogKind, records: Record<string, unknown>) =>
    Object.keys(records).map((id) => ({ kind, id }));
  return [
    ...refs('project', snapshot.projects),
    ...refs('task', snapshot.tasks),
    ...refs('terminal', snapshot.terminals),
    ...refs('conversation-link', snapshot.conversationLinks),
  ];
}

export function readHiddenProjectIds(source: Source): Set<string> {
  const rows = source
    .select({ id: hostCatalogHiddenProjects.projectId })
    .from(hostCatalogHiddenProjects)
    .all();
  return new Set(rows.map((row) => row.id));
}

/** Follows merges to the id in use now. A host replaced twice can chain them. */
export function resolveProjectId(source: Source, projectId: string): string {
  const visited = new Set<string>();
  let current = projectId;
  while (!visited.has(current)) {
    visited.add(current);
    const merge = source
      .select({ next: hostCatalogProjectMerges.newProjectId })
      .from(hostCatalogProjectMerges)
      .where(eq(hostCatalogProjectMerges.oldProjectId, current))
      .get();
    if (!merge) break;
    current = merge.next;
  }
  return current;
}

export function readPendingViewStateMoves(source: Source) {
  return source
    .select()
    .from(hostCatalogProjectMerges)
    .where(isNull(hostCatalogProjectMerges.viewStateMovedAt))
    .all();
}

export function markViewStateMoved(source: Source, oldProjectIds: readonly string[], now: number) {
  source
    .update(hostCatalogProjectMerges)
    .set({ viewStateMovedAt: now })
    .where(inArray(hostCatalogProjectMerges.oldProjectId, [...oldProjectIds]))
    .run();
}
