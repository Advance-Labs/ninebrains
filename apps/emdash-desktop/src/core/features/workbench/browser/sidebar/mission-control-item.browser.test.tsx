import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MissionControlSidebarItem } from './mission-control-item';

const navigate = vi.hoisted(() => vi.fn());

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  isCurrentView: () => false,
  useNavigate: () => ({ navigate }),
  useWorkspaceSlots: () => ({ currentView: 'home' }),
}));

vi.mock('@core/features/mission-control/contributions/needs-you-count', () => ({
  useNeedsYouCount: () => 2,
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('mission control sidebar item', () => {
  it('badges the Needs-you count and opens the view', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MissionControlSidebarItem />));

    expect(host.textContent).toBe('Mission Control2');
    await act(async () => host.querySelector('button')!.click());
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'mission-control' }));

    await act(async () => root.unmount());
    host.remove();
  });
});
