import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';

vi.mock('@core/features/tasks/api/browser/stores/preview-server-store', () => ({
  PreviewServerStore: class {
    start = vi.fn();
    dispose = vi.fn();
  },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

interface HydrationInternals {
  initialize(): void;
  suspend(): void;
}

/**
 * Builds a TaskComposition whose conversation list failed to load (the
 * Resource swallowed the fetch error, leaving data null), as happens when the
 * host is briefly unavailable while the task view is rebuilt.
 */
function createHarness() {
  const workspace = {
    path: '/repo',
    sshConnectionId: undefined,
    get: () => ({ unbindSession: vi.fn() }),
  };
  const list = {
    data: null as unknown[] | null,
    error: 'host unavailable' as string | undefined,
    load: vi.fn(async () => {}),
  };
  const paneLayout = {
    hydrate: vi.fn(async () => true),
    startPersistence: vi.fn(),
    stopPersistence: vi.fn(),
    focusedPane: { tabOrder: [] as string[] },
  };
  const taskView = Object.create(TaskComposition.prototype) as TaskComposition;
  Object.defineProperties(taskView, {
    projectId: { value: 'project-1' },
    space: { value: { ready: Promise.resolve() } },
    paneLayout: { value: paneLayout },
    editorView: { value: { disposeFiles: vi.fn() } },
    _conversations: { value: { list, conversations: new Map() } },
    _terminals: { value: { hostAccess: undefined } },
    _workspace: { value: workspace, writable: true },
    _acquiredWorkspaceId: { value: 'workspace-1', writable: true },
    _paneHydrated: { value: false, writable: true },
    _initializing: { value: false, writable: true },
    _sessionDisposers: { value: [], writable: true },
    previewServers: { value: null, writable: true },
    diffView: { value: null, writable: true },
    prStore: { value: null, writable: true },
  });
  return { taskView: taskView as unknown as HydrationInternals, list, paneLayout };
}

describe('TaskComposition pane hydration', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does not restore or persist the pane layout while the conversation list is unloaded', async () => {
    const { taskView, paneLayout } = createHarness();

    taskView.initialize();
    await vi.advanceTimersByTimeAsync(0);

    // Restoring now would auto-close every conversation tab; persisting would
    // then overwrite the stored layout with an empty one.
    expect(paneLayout.hydrate).not.toHaveBeenCalled();
    expect(paneLayout.startPersistence).not.toHaveBeenCalled();
  });

  it('retries and restores once the conversation list loads', async () => {
    const { taskView, list, paneLayout } = createHarness();

    taskView.initialize();
    await vi.advanceTimersByTimeAsync(0);
    expect(paneLayout.hydrate).not.toHaveBeenCalled();

    list.data = [];
    list.error = undefined;
    // End the harness at the restore: releasing the workspace mid-hydration
    // takes the composition's early return before workspace-bound setup.
    paneLayout.hydrate.mockImplementationOnce(async () => {
      Object.assign(taskView, { _acquiredWorkspaceId: null });
      return true;
    });
    await vi.advanceTimersByTimeAsync(2000);

    expect(paneLayout.hydrate).toHaveBeenCalledTimes(1);
    expect(list.load).toHaveBeenCalledTimes(2);
  });

  it('cancels the pending retry when the composition is suspended', async () => {
    const { taskView, list } = createHarness();

    taskView.initialize();
    await vi.advanceTimersByTimeAsync(0);
    taskView.suspend();
    await vi.advanceTimersByTimeAsync(5000);

    expect(list.load).toHaveBeenCalledTimes(1);
  });
});
