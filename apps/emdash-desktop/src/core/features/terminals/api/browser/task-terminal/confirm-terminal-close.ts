import { getProjectSharingStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { openModal } from '@core/manifests/browser/modal-api';

/**
 * Asks before a terminal is closed, if that ends work other computers can see. Answers yes without
 * asking for a terminal only this computer has, and also while the host is offline: closing then
 * fails anyway, and the error is more useful than a question.
 */
export async function confirmTerminalClose(
  projectId: string,
  terminalName: string
): Promise<boolean> {
  const sharing = await getProjectSharingStore(projectId)?.settled();
  if (!sharing?.isShared || sharing.isOffline) return true;
  const outcome = await openModal('confirmActionModal', {
    title: 'Close terminal on every computer?',
    description: `"${terminalName}" is on a shared host. It closes on every computer, and whatever is running in it ends.`,
    confirmLabel: 'Close for everyone',
    variant: 'destructive',
  });
  return outcome.success;
}
