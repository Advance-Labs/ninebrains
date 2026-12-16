import {
  getProjectManagerStore,
  getProjectSharingStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { projectAvailabilityUiContribution } from './project-availability-ui';

/**
 * Why tasks, terminals and the project itself cannot be changed now; undefined when they can. Only
 * a shared host refuses while it is offline. Reactive: read it in an `observer` or a reaction.
 */
export function sharedHostEditDisabledReason(projectId: string): string | undefined {
  if (!getProjectSharingStore(projectId)?.isOffline) return undefined;
  return (
    projectAvailabilityUiContribution.getLiveActionDisabledReason(projectId) ??
    projectAvailabilityUiContribution.defaultLiveActionDisabledReason
  );
}

/** Whether a change to this project reaches other computers. Reactive, like the above. */
export function isOnSharedHost(projectId: string): boolean {
  return getProjectSharingStore(projectId)?.isShared ?? false;
}

/** The same, but also true while it is unknown. For warnings before a change. */
export function mayBeOnSharedHost(projectId: string): boolean {
  return getProjectSharingStore(projectId)?.mayBeShared ?? false;
}

/**
 * A sentence for a question or a notice about a change for everyone, if someone else is connected
 * right now. The server counts connections, not computers, so the text says so.
 */
export async function otherConnectionsNote(projectId: string): Promise<string | undefined> {
  try {
    const others = await getProjectManagerStore().countOtherConnections(projectId);
    if (!others) return undefined;
    return others === 1
      ? 'There is 1 other connection right now, usually another computer.'
      : `There are ${others} other connections right now, usually other computers.`;
  } catch {
    return undefined;
  }
}
