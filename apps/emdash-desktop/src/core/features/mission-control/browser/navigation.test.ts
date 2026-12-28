import { describe, expect, it, vi } from 'vitest';
import { landOnFirstLaunch, toggleMissionControl } from '../contributions/navigation';

const ref = (viewId: string) => ({ viewId, key: viewId, params: {} }) as never;

describe('mission control navigation', () => {
  it('lands on Mission Control on the first launch only', () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    const navigate = vi.fn();

    landOnFirstLaunch({ navigate }, storage);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]?.[0]).toMatchObject({ viewId: 'mission-control' });

    landOnFirstLaunch({ navigate }, storage);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('toggles to Mission Control and back to the previous view', () => {
    const navigate = vi.fn();
    const history = { nearestBefore: () => ({ ref: ref('task') }) };

    toggleMissionControl({ currentViewId: 'task', navigate }, history as never, ref('home'));
    expect(navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewId: 'mission-control' })
    );

    toggleMissionControl(
      { currentViewId: 'mission-control', navigate },
      history as never,
      ref('home')
    );
    expect(navigate).toHaveBeenLastCalledWith(ref('task'));
  });
});
