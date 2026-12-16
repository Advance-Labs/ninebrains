import { err, ok, type Result } from '@emdash/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { HostCatalog } from '@core/features/host-catalog/api/node/host-catalog';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { MutationError } from '@core/primitives/wire/api/mutations';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects } from '@core/services/app-db/node/schema';

export type HideProjectDependencies = {
  db: AppDb;
  hostCatalog: Pick<HostCatalog, 'hideProject'>;
  projects: Pick<ProjectAttachmentManager, 'invalidate'>;
};

/**
 * Removes a shared project from this computer only: its agents, worktrees and records stay on the
 * host for the other computers. Works while the host is offline.
 */
export async function hideProject(
  dependencies: HideProjectDependencies,
  projectId: string
): Promise<Result<void, MutationError>> {
  const [project] = await dependencies.db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
    .limit(1);
  if (!project) {
    return err({ type: 'project-not-found', message: `Project ${projectId} was not found` });
  }
  const hidden = await dependencies.hostCatalog.hideProject(projectId);
  if (!hidden.success) {
    return err({
      type: hidden.error.type,
      message:
        hidden.error.type === 'not-remote'
          ? 'Only a project on a remote host can be removed from just this computer.'
          : `Project ${projectId} was not found`,
    });
  }
  await dependencies.projects.invalidate(projectId, 'deletion');
  return ok();
}
