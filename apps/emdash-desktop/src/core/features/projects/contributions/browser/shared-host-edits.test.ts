import { beforeEach, describe, expect, it, vi } from 'vitest';
import { otherConnectionsNote, sharedHostEditDisabledReason } from './shared-host-edits';

const mocks = vi.hoisted(() => ({
  isOffline: false,
  countOtherConnections: vi.fn(),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSharingStore: () => ({ isOffline: mocks.isOffline }),
  getProjectManagerStore: () => ({ countOtherConnections: mocks.countOtherConnections }),
}));
vi.mock('./project-availability-ui', () => ({
  projectAvailabilityUiContribution: {
    getLiveActionDisabledReason: () => 'Zephyr is offline.',
    defaultLiveActionDisabledReason: 'Offline.',
  },
}));

describe('changes to a project on a shared host', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOffline = false;
  });

  it('are only refused by a shared host that is offline', () => {
    expect(sharedHostEditDisabledReason('project-1')).toBeUndefined();
    mocks.isOffline = true;
    expect(sharedHostEditDisabledReason('project-1')).toBe('Zephyr is offline.');
  });

  it.each([
    [1, /1 other connection .*another computer/],
    [3, /3 other connections/],
  ])('mention %i others', async (others, text) => {
    mocks.countOtherConnections.mockResolvedValue(others);
    expect(await otherConnectionsNote('project-1')).toMatch(text);
    expect(mocks.countOtherConnections).toHaveBeenCalledWith('project-1');
  });

  it('mention nobody when alone, when the server cannot say, or when asking fails', async () => {
    mocks.countOtherConnections.mockResolvedValueOnce(0);
    expect(await otherConnectionsNote('project-1')).toBeUndefined();
    mocks.countOtherConnections.mockResolvedValueOnce(null);
    expect(await otherConnectionsNote('project-1')).toBeUndefined();
    mocks.countOtherConnections.mockRejectedValueOnce(new Error('gone'));
    expect(await otherConnectionsNote('project-1')).toBeUndefined();
  });
});
