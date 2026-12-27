/**
 * F20, desktop links. Its own file: `RowChips` needs the task stores mocked, which the other F20
 * surfaces import for real.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { RowChips } from '@core/features/mission-control/browser/row-chips';
import type { MissionRow } from '@core/features/mission-control/browser/rows';

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => {}) }));
let confirm: (outcome: { success: true; data: string }) => void = () => {};
const openModal = vi.hoisted(() => vi.fn());
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  openExternal,
  copyTextToClipboard: vi.fn(),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal }));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ currentRef: { viewId: 'mission-control' } }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({}),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskPrAssociationStore: () => ({
    pullRequests: [
      {
        url: 'https://github.com/acme/widgets/pull/1',
        identifier: '#1',
        status: 'open',
        checks: [],
      },
    ],
  }),
}));
vi.mock('@core/features/tasks/contributions/browser/task-git-diff-stats', () => ({
  TaskGitDiffStats: () => null,
}));

const row = {
  id: 'r1',
  projectId: 'p1',
  taskId: 't1',
  group: 'ready_for_review',
} as MissionRow;

describe('F20 links on the desktop', () => {
  it('"Open PR" opens the link only after a confirm that shows the full URL', async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    openModal.mockReturnValue(new Promise((resolve) => (confirm = resolve)));
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(<RowChips row={row} />));
    const open = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Open PR')!;
    await act(async () => open.click());
    expect(openModal).toHaveBeenCalledWith(
      'confirmExternalLinkModal',
      expect.objectContaining({ url: 'https://github.com/acme/widgets/pull/1' })
    );
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => confirm({ success: true, data: 'default-browser' }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/widgets/pull/1');
    act(() => root.unmount());
    host.remove();
  });
});
