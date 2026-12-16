import type { HostRef } from '@emdash/core/primitives/host/api';
import type { Result } from '@emdash/shared';
import type { CatalogGateway } from './catalog-gateway';

export type ProjectVisibilityError =
  | { type: 'project-not-found'; projectId: string }
  /** Only a project on a remote host can be hidden; a local one is deleted instead. */
  | { type: 'not-remote'; projectId: string };

/**
 * The desktop side of every shared host's catalog. `bootServices` builds the one
 * `HostCatalogService` before `TaskService` and exposes it as `ServicesBundle.hostCatalog`.
 */
export interface HostCatalog {
  /** Writes to the host. Pass this to whatever creates, changes or deletes shared records. */
  readonly gateway: CatalogGateway;
  /**
   * Removes a shared project from this computer only. The host, its agents, its worktrees and
   * other computers are untouched. Works offline. Hiding a hidden project succeeds.
   */
  hideProject(projectId: string): Promise<Result<void, ProjectVisibilityError>>;
  /**
   * Shows a hidden project again with its tasks and settings. Opening the repository again must
   * come here: `gateway.createProject` returns the hidden project's id. A shown project succeeds.
   */
  unhideProject(projectId: string): Promise<Result<void, ProjectVisibilityError>>;
  isHidden(projectId: string): boolean;
  listHiddenProjects(host: HostRef): { projectId: string; name: string }[];
  /** The id a project has now, following the merge of a local id into the host's id. */
  currentProjectId(projectId: string): string;
}
