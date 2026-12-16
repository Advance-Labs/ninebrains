import type { SessionViewer } from '@emdash/core/primitives/session-control/api';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';

let viewerPromise: Promise<SessionViewer> | null = null;

/** This desktop as a session viewer. Constant for the life of the process, so fetched once. */
export function getSessionViewer(): Promise<SessionViewer> {
  viewerPromise ??= getHostClient()
    .then((client) => client.getViewerIdentity())
    .catch((error: unknown) => {
      viewerPromise = null;
      throw error;
    });
  return viewerPromise;
}
