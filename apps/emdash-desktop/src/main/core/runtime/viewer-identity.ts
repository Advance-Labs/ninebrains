import { hostname } from 'node:os';
import type { SessionViewer } from '@emdash/core/primitives/session-control/api';
import { getDesktopClientId } from './desktop-client-id';

const MAX_LABEL_LENGTH = 64;

/** This desktop as a session viewer: the id it already sends in the host handshake, plus a name. */
export async function getViewerIdentity(): Promise<SessionViewer> {
  return { viewerId: await getDesktopClientId(), label: viewerLabel(hostname()) };
}

/** The computer's name without macOS's `.local` suffix. */
export function viewerLabel(name: string): string {
  const label = name
    .replace(/\.local$/i, '')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
  return label || 'Another computer';
}
