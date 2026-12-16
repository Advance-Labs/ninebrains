import type { HostRef } from '@emdash/core/primitives/host/api';
import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { err, ok, type Result } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  createWorkspaceRegistry,
  type WorkspaceClaimError,
} from '@core/features/workspaces/api/node/registry';
import { workspaceHostStorage } from '@core/features/workspaces/api/node/workspace-identity-service';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, type ProjectRow } from '@core/services/app-db/node/schema';

export type RegisterRepositoryWorkspaceError =
  | WorkspaceClaimError
  | { type: 'project-already-linked'; projectId: string; workspaceId: string };

export type RegisterRepositoryWorkspaceInput = {
  project: { id: string; name: string; baseRef: string | null };
  host: HostRef;
  record: WorkspaceRecord;
  /** The host's copy of this same project can already be stored here. */
  mayBeMirrored?: boolean;
};

/** The visible project that uses this repository workspace, if any. */
export function findLinkedProject(
  db: Pick<AppDb, 'select'>,
  repositoryWorkspaceId: string
): { id: string } | undefined {
  return db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.repositoryWorkspaceId, repositoryWorkspaceId), isNull(projects.deletedAt))
    )
    .limit(1)
    .get();
}

/**
 * Commits one Project and its Host-acknowledged Repository identity atomically. The
 * Host call intentionally happens before this module: a failed desktop transaction
 * leaves only an unassociated Host record, which snapshot Observe can safely mirror.
 */
export function registerRepositoryWorkspace(
  db: AppDb,
  input: RegisterRepositoryWorkspaceInput
): Result<ProjectRow, RegisterRepositoryWorkspaceError> {
  const registry = createWorkspaceRegistry(db);
  const { location, sshConnectionId } = workspaceHostStorage(input.host);

  return db.transaction((tx) => {
    const linked = findLinkedProject(tx, input.record.id);
    if (linked && !(input.mayBeMirrored && linked.id === input.project.id)) {
      return err({
        type: 'project-already-linked',
        projectId: linked.id,
        workspaceId: input.record.id,
      });
    }

    const claimed = registry.claim(
      {
        host: { location, sshConnectionId },
        record: input.record,
      },
      tx
    );
    if (!claimed.success) return claimed;

    const insert = tx.insert(projects).values({
      ...input.project,
      repositoryWorkspaceId: input.record.id,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    });
    const row = (
      input.mayBeMirrored
        ? insert.onConflictDoUpdate({
            target: projects.id,
            set: {
              baseRef: input.project.baseRef,
              repositoryWorkspaceId: input.record.id,
              deletedAt: null,
            },
          })
        : insert
    )
      .returning()
      .get();
    log.info('registerRepositoryWorkspace: claimed canonical repository workspace', {
      projectId: row.id,
      workspaceId: input.record.id,
    });
    return ok(row);
  });
}
