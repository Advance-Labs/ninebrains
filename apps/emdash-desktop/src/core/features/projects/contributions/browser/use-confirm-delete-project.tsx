import { toast } from '@emdash/ui/react/primitives';
import { getAutomationsClient } from '@core/features/automations/api/browser/client';
import type { ProjectRemovalMode, ProjectRemovalScope } from '@core/features/projects/api';
import { getProjectsWireClient } from '@core/features/projects/api/browser/client';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import type { Automation } from '@core/primitives/automations/api';

async function listProjectAutomations(projectId: string): Promise<Automation[]> {
  return getAutomationsClient()
    .then((client) => client.list({ projectId }))
    .catch(() => []);
}

function deleteProjectDescription(projectLabel: string, automations: Automation[]) {
  if (automations.length === 0) {
    return `"${projectLabel}" will be deleted. The project folder and worktrees will stay on the filesystem.`;
  }

  return (
    <div className="space-y-3">
      <p>
        {`"${projectLabel}" will be deleted. The project folder and worktrees will stay on the filesystem.`}
      </p>
      <div className="space-y-2">
        <p className="text-foreground-muted">
          {automations.length === 1 ? 'This automation' : 'These automations'} will be detached from
          the project and will not run until attached to another project:
        </p>
        <ul className="max-h-32 space-y-1 overflow-auto rounded-md border border-border bg-background-secondary p-2 text-sm">
          {automations.map((automation) => (
            <li key={automation.id} className="truncate">
              {automation.name}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

async function projectRemovalMode(projectId: string): Promise<ProjectRemovalMode> {
  return (await getProjectsWireClient()).getProjectRemovalMode({ projectId });
}

const REMOVE_FROM_THIS_COMPUTER =
  'Its agents keep running, and its tasks and worktrees stay on the host. To see it here again, add the same folder.';

function removeProjectDialog(mode: 'shared' | 'unreachable', projectLabel: string) {
  return {
    title: 'Remove project',
    description: (
      <div className="space-y-3">
        <p>{`"${projectLabel}" will be removed from this computer. ${REMOVE_FROM_THIS_COMPUTER}`}</p>
        {mode === 'unreachable' && (
          <p className="text-foreground-muted">
            Its host is offline. Reconnect to delete the project for everyone.
          </p>
        )}
      </div>
    ),
    confirmLabel: 'Remove',
    ...(mode === 'shared' && {
      checkbox: {
        label: 'Delete it for everyone, with its tasks, running agents and worktrees',
      },
    }),
  };
}

export function useConfirmDeleteProject() {
  const openConfirmDeleteProject = useOpenModal('confirmActionModal');

  return async ({
    projectId,
    projectLabel,
    onDeleted,
  }: {
    projectId: string;
    projectLabel: string;
    onDeleted?: () => void;
  }) => {
    const mode = await projectRemovalMode(projectId);
    const outcome = await openConfirmDeleteProject(
      mode === 'local'
        ? {
            title: 'Delete project',
            description: deleteProjectDescription(
              projectLabel,
              await listProjectAutomations(projectId)
            ),
            confirmLabel: 'Delete',
          }
        : removeProjectDialog(mode, projectLabel)
    );
    if (!outcome.success) return;
    const scope: ProjectRemovalScope =
      mode === 'local' || outcome.data?.checked ? 'everyone' : 'this-computer';
    void getProjectManagerStore()
      .deleteProject(projectId, scope)
      .catch((error: unknown) => {
        toast.error(`Could not remove "${projectLabel}"`, {
          description: error instanceof Error ? error.message : String(error),
        });
      });
    onDeleted?.();
  };
}
