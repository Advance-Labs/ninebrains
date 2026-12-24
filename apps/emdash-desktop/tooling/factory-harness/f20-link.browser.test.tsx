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
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({ openExternal }));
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
  // KNOWN GAP (owner V, R4-2): an https link must open only after a confirm. When the confirm
  // exists, assert that the first click opens nothing and that confirming opens the URL.
  it('KNOWN GAP: "Open PR" opens the link with no confirm', async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(<RowChips row={row} />));
    const open = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Open PR')!;
    await act(async () => open.click());
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/widgets/pull/1');
    act(() => root.unmount());
    host.remove();
  });
});
