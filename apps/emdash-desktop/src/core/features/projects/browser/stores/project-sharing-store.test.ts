import { observable, runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectHostAccessState } from '@core/features/projects/api/browser/stores/project-context';
import { ProjectSharingStore } from '@core/features/projects/api/browser/stores/project-sharing-store';

const getProjectRemovalMode = vi.hoisted(() => vi.fn());
vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({ getProjectRemovalMode }),
}));

const ready: ProjectHostAccessState = { kind: 'ready', hostGeneration: 1 };
const degraded = (
  situation: Extract<ProjectHostAccessState, { kind: 'degraded' }>['situation']
): ProjectHostAccessState => ({ kind: 'degraded', situation, recovery: 'automatic' });

describe('ProjectSharingStore', () => {
  beforeEach(() => vi.resetAllMocks());

  it('never asks about a local project', async () => {
    const store = new ProjectSharingStore({ id: 'p', type: 'local' }, { state: ready });
    await store.settled();
    expect(store.isShared).toBe(false);
    expect(getProjectRemovalMode).not.toHaveBeenCalled();
  });

  it('follows the connection to a shared host', async () => {
    const host = observable<{ state: ProjectHostAccessState }>({ state: ready }, undefined, {
      deep: false,
    });
    getProjectRemovalMode.mockResolvedValue('shared');
    const store = new ProjectSharingStore({ id: 'p', type: 'ssh' }, host);
    await store.settled();
    expect([store.isShared, store.isOffline]).toEqual([true, false]);

    getProjectRemovalMode.mockResolvedValue('unreachable');
    runInAction(() => (host.state = degraded('offline')));
    // Right away, without waiting for the answer.
    expect(store.isOffline).toBe(true);
    await store.settled();
    expect([store.isShared, store.isOffline]).toEqual([true, true]);

    getProjectRemovalMode.mockResolvedValue('shared');
    runInAction(() => (host.state = ready));
    await store.settled();
    expect([store.isShared, store.isOffline]).toEqual([true, false]);
    store.dispose();
  });

  it('leaves an offline host that was never shared alone', async () => {
    getProjectRemovalMode.mockResolvedValue('local');
    const store = new ProjectSharingStore({ id: 'p', type: 'ssh' }, { state: degraded('offline') });
    await store.settled();
    expect([store.isShared, store.isOffline]).toEqual([false, false]);
    store.dispose();
  });

  it('does not call a connected host offline because the project has a problem', async () => {
    getProjectRemovalMode.mockResolvedValue('shared');
    const store = new ProjectSharingStore(
      { id: 'p', type: 'ssh' },
      { state: degraded('attention') }
    );
    await store.settled();
    expect(store.isOffline).toBe(false);
    store.dispose();
  });
});
