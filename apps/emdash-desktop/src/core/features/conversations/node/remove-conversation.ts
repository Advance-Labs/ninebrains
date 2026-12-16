import { hostRefFromParts } from '@emdash/core/primitives/host/api';
import { log } from '@emdash/shared/logger';
import {
  executeConversationRemoval,
  tombstoneConversationForRemoval,
  type ConversationRemovalBroker,
} from '@core/features/conversations/api/node/operations/conversation-removal';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import {
  writeSharedFirst,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import type { AppDb } from '@core/services/app-db/node/db';
import type { ConversationRow } from '@core/services/app-db/node/schema';
import { reconcileSweepTriggers } from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';

/**
 * User-initiated conversation deletion (ADR 0006): against a reachable host the
 * removal verb runs in the foreground — kill any live session, delete the host index
 * row — and the mirror row untracks immediately (today's UX). Against an unreachable
 * host the deletion no longer queues anywhere: the mirror row is marked with a durable
 * deletion tombstone and stays visible as the pending state; the reconcile sweep
 * executes the same verb once the host is reachable.
 */
export async function removeConversationOrTombstone(
  db: AppDb,
  runtimes: ConversationRemovalBroker,
  catalogs: Pick<SharedCatalogResolver, 'forProject'>,
  row: Pick<ConversationRow, 'id' | 'projectId' | 'location' | 'sshConnectionId'>
): Promise<'removed' | 'tombstoned'> {
  const host = hostRefFromParts(row.location, row.sshConnectionId);
  const outcome = await executeConversationRemoval(runtimes, host, row.id);
  if (typeof outcome !== 'string') {
    throw new Error(
      `Failed to delete conversation ${row.id} on its host: ${outcome.failed.message}`
    );
  }
  const createdAt = Date.now();
  if (outcome === 'unreachable') {
    db.transaction((tx) =>
      tombstoneConversationForRemoval(tx, { conversationId: row.id, createdAt })
    );
    // Tombstoned-while-reachable trigger (ADR 0006): reachability may have flapped
    // mid-call, so poke the reconcile sweep — a genuinely unreachable host makes the
    // sweep a no-op attempt with no backoff.
    reconcileSweepTriggers.poke(host);
    return 'tombstoned';
  }
  // The RPC's positive success keeps the foreground UX: the row leaves live reads now;
  // the next sync delivery would confirm the same.
  createConversationRegistry(db).untrack([row.id], new Date(createdAt).toISOString());
  // The conversation is gone from the host, so a link left behind points at nothing and is
  // harmless; it also goes when its task is deleted.
  if (row.projectId) {
    const unlinked = await writeSharedFirst(catalogs, row.projectId, (catalog) =>
      catalog.remove('conversation-link', row.id)
    );
    if (!unlinked.success) {
      log.warn('removeConversation: the shared host kept the task link', {
        conversationId: row.id,
        error: unlinked.error.message,
      });
    }
  }
  return 'removed';
}
