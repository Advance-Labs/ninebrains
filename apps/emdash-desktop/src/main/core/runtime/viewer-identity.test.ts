import { sessionViewerSchema } from '@emdash/core/primitives/session-control/api';
import { describe, expect, it, vi } from 'vitest';
import { getViewerIdentity, viewerLabel } from './viewer-identity';

vi.mock('./desktop-client-id', () => ({ getDesktopClientId: async () => 'desktop-1' }));

describe('viewer identity', () => {
  it('uses the persistent client id and satisfies the wire schema', async () => {
    const identity = await getViewerIdentity();
    expect(identity.viewerId).toBe('desktop-1');
    expect(sessionViewerSchema.parse(identity)).toEqual(identity);
  });

  it('cleans up the computer name', () => {
    expect(viewerLabel('MacBook-Pro.local')).toBe('MacBook-Pro');
    expect(viewerLabel('x'.repeat(100))).toHaveLength(64);
    expect(viewerLabel('')).toBe('Another computer');
  });
});
