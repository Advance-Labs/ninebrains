import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmTerminalClose } from '@core/features/terminals/api/browser/task-terminal/confirm-terminal-close';

const mocks = vi.hoisted(() => ({
  openModal: vi.fn(),
  sharing: undefined as { isShared: boolean; isOffline: boolean } | undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal: mocks.openModal }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSharingStore: () => mocks.sharing && { settled: async () => mocks.sharing },
}));

describe('confirmTerminalClose', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    ['a local terminal', undefined],
    ['a host only we use', { isShared: false, isOffline: false }],
    ['an offline shared host, which will refuse', { isShared: true, isOffline: true }],
  ])('does not ask for %s', async (_case, sharing) => {
    mocks.sharing = sharing;
    expect(await confirmTerminalClose('project-1', 'Build')).toBe(true);
    expect(mocks.openModal).not.toHaveBeenCalled();
  });

  it.each([true, false])('asks on a shared host, answer %s', async (success) => {
    mocks.sharing = { isShared: true, isOffline: false };
    mocks.openModal.mockResolvedValue({ success });
    expect(await confirmTerminalClose('project-1', 'Build')).toBe(success);
    expect(mocks.openModal).toHaveBeenCalledExactlyOnceWith(
      'confirmActionModal',
      expect.objectContaining({
        description: expect.stringMatching(/every computer.*running in it ends/),
      })
    );
  });
});
