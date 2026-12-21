import type * as UiPrimitives from '@emdash/ui/react/primitives';
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskViewKind } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { TaskMainPanel } from './main-panel';

// The Task view's state → screen routing. `taskViewKind` has its own tests
// (task-selectors.test.ts); here it is pinned per case so each branch of the
// panel renders, and the actions it offers reach the right calls.

type FakeTaskStore = {
  state: 'unregistered' | 'unprovisioned' | 'provisioned';
  phase: string | null;
  errorMessage?: string;
  data: { id: string; name: string; workspaceId?: string };
  workspaceObservedStatus: 'present' | 'missing' | null;
  workspaceCreation: { stage: string; startedAt: number } | null;
  workspaceCreateOutcome: { status: 'failed'; stage?: string; message?: string } | null;
};

const mocks = vi.hoisted(() => ({
  kind: 'ready' as TaskViewKind,
  store: undefined as FakeTaskStore | undefined,
  hostDisabled: false,
  provisionTask: vi.fn(async () => ({ kind: 'active' })),
  reprovision: vi.fn(async () => ({ success: true }) as { success: boolean; error?: unknown }),
  removeAndReprovision: vi.fn(async () => ({ success: true })),
  toastError: vi.fn(),
  collapseSidebar: vi.fn(),
  sidebarCollapsed: false,
  zen: false,
  offline: 'Live actions are unavailable while Zephyr is offline.',
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => mocks.store,
  getTaskManagerStore: () => ({ provisionTask: mocks.provisionTask }),
  taskViewKind: () => mocks.kind,
  taskHostActionAvailability: () => ({ kind: mocks.hostDisabled ? 'disabled' : 'enabled' }),
  taskErrorMessage: (store: FakeTaskStore | undefined) => store?.errorMessage,
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    Boundary: ({ children }: { children: ReactNode }) => <>{children}</>,
    getLiveActionDisabledReason: () => mocks.offline,
    defaultLiveActionDisabledReason: mocks.offline,
  },
}));
vi.mock('@core/features/workspaces/api/browser/client', () => ({
  getWorkspacesWireClient: async () => ({
    reprovision: mocks.reprovision,
    removeAndReprovision: mocks.removeAndReprovision,
  }),
}));
vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<typeof UiPrimitives>()),
  toast: { error: mocks.toastError },
  useCollapsiblePanelBinding: () => ({ groupProps: {}, collapsiblePanelProps: {} }),
}));
// Ready-state chrome: stand-ins for the column and sidebar, plus the layout seams they sit in.
vi.mock('./view/task-main-column', () => ({
  TaskMainColumn: () => <div data-testid="task-main-column" />,
}));
vi.mock('./view/task-sidebar', () => ({
  TaskSidebar: () => <div data-testid="task-sidebar" />,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    isSidebarCollapsed: mocks.sidebarCollapsed,
    space: {},
    paneLayout: {},
    chrome: { commands: { collapseSidebar: mocks.collapseSidebar } },
  }),
}));
vi.mock('@core/features/workbench/contributions/browser/layout-provider', () => ({
  useWorkspaceLayoutContext: () => ({ isZenActive: mocks.zen }),
}));
vi.mock('@core/features/workbench/api/browser/task-tab-registry', () => ({
  taskTabView: {
    TabLayoutProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  },
}));
vi.mock('@core/primitives/mementos/browser', () => ({
  createLayoutStorage: () => ({}),
}));

function store(overrides: Partial<FakeTaskStore> = {}): FakeTaskStore {
  return {
    state: 'unprovisioned',
    phase: null,
    data: { id: 'task-1', name: 'Task', workspaceId: 'workspace-1' },
    workspaceObservedStatus: 'present',
    workspaceCreation: null,
    workspaceCreateOutcome: null,
    ...overrides,
  };
}

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('TaskMainPanel', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.kind = 'ready';
    mocks.store = store({ state: 'provisioned' });
    mocks.hostDisabled = false;
    mocks.sidebarCollapsed = false;
    mocks.zen = false;
    for (const fn of [
      mocks.provisionTask,
      mocks.reprovision,
      mocks.removeAndReprovision,
      mocks.toastError,
    ]) {
      fn.mockClear();
    }
    mocks.reprovision.mockImplementation(async () => ({ success: true }));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function render(): Promise<void> {
    await act(async () => root.render(<TaskMainPanel />));
  }

  const text = () => host.textContent ?? '';
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === label);

  async function click(label: string): Promise<void> {
    const target = button(label);
    expect(target, `button "${label}"`).toBeDefined();
    await act(async () => target!.click());
    // The handlers await the wire client before acting; let those microtasks land.
    await act(async () => {});
  }

  describe('task creation', () => {
    it('shows a loader while the task is being created', async () => {
      mocks.kind = 'creating';
      await render();
      expect(text()).toContain('Creating task');
    });

    it('shows the creation error', async () => {
      mocks.kind = 'create-error';
      mocks.store = store({ state: 'unregistered', errorMessage: 'Branch name is taken' });
      await render();
      expect(text()).toContain('Error creating task');
      expect(text()).toContain('Branch name is taken');
    });
  });

  describe('project state', () => {
    it('waits while the project loads', async () => {
      mocks.kind = 'project-hydrating';
      await render();
      expect(text()).toContain('Loading project…');
    });

    it('shows the workspace setup error', async () => {
      mocks.kind = 'project-error';
      mocks.store = store({ errorMessage: 'Project path is gone' });
      await render();
      expect(text()).toContain('Failed to set up workspace');
      expect(text()).toContain('Project path is gone');
    });
  });

  describe('provisioning', () => {
    it('holds the loader back briefly so fast activations do not flash', async () => {
      vi.useFakeTimers();
      mocks.kind = 'provisioning';
      mocks.store = store({ phase: 'provision' });
      await render();
      expect(text()).toBe('');
      await act(async () => vi.advanceTimersByTime(300));
      expect(text()).toContain('Activating workspace…');
    });

    it('names the worktree creation stage', async () => {
      vi.useFakeTimers();
      mocks.kind = 'provisioning';
      mocks.store = store({
        phase: 'provision',
        workspaceCreation: { stage: 'add-worktree', startedAt: 0 },
      });
      await render();
      await act(async () => vi.advanceTimersByTime(300));
      expect(text()).toContain('Creating workspace…');
      expect(text()).toContain('Creating the worktree…');
    });

    it('shows an activation failure at once and retries it', async () => {
      mocks.kind = 'provision-error';
      mocks.store = store({ phase: 'provision-error', errorMessage: 'Host refused' });
      await render();
      expect(text()).toContain('Workspace activation failed');
      expect(text()).toContain('Host refused');
      await click('Retry');
      expect(mocks.provisionTask).toHaveBeenCalledWith('task-1');
    });

    it('shows where worktree creation failed', async () => {
      mocks.kind = 'provision-error';
      mocks.store = store({
        phase: 'provision-error',
        workspaceCreateOutcome: { status: 'failed', stage: 'add-worktree', message: 'locked' },
      });
      await render();
      expect(text()).toContain('Workspace creation failed');
      expect(text()).toContain('Failed at add-worktree: locked');
    });

    it('disables retry with the reason while the host is offline', async () => {
      mocks.kind = 'provision-error';
      mocks.hostDisabled = true;
      mocks.store = store({ phase: 'provision-error' });
      await render();
      const retry = button('Retry')!;
      expect(retry.disabled).toBe(true);
      expect(retry.title).toBe(mocks.offline);
    });
  });

  describe('missing workspace', () => {
    it('offers re-provision for an unprovisioned task whose workspace is missing', async () => {
      mocks.kind = 'idle';
      mocks.store = store({ workspaceObservedStatus: 'missing' });
      await render();
      expect(text()).toContain('Workspace is missing');
      await click('Re-provision');
      expect(mocks.reprovision).toHaveBeenCalledWith({ workspaceId: 'workspace-1' });
      expect(mocks.provisionTask).toHaveBeenCalledWith('task-1');
    });

    // Regression (#208): an open Task whose worktree was deleted rendered as ready, and every
    // session spawned into the dead directory.
    it('says the worktree was deleted when it vanishes under an open task', async () => {
      mocks.kind = 'ready';
      mocks.store = store({ state: 'provisioned', workspaceObservedStatus: 'missing' });
      await render();
      expect(text()).toContain('Worktree was deleted');
      expect(host.querySelector('[data-testid="task-main-column"]')).toBeNull();
      await click('Re-provision');
      expect(mocks.reprovision).toHaveBeenCalledWith({ workspaceId: 'workspace-1' });
    });

    it('removes first only after the user confirms', async () => {
      mocks.kind = 'idle';
      mocks.store = store({ workspaceObservedStatus: 'missing' });
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      await render();
      await click('Remove and re-provision');
      expect(confirm).toHaveBeenCalledOnce();
      expect(mocks.removeAndReprovision).not.toHaveBeenCalled();

      confirm.mockReturnValue(true);
      await click('Remove and re-provision');
      expect(mocks.removeAndReprovision).toHaveBeenCalledWith({ workspaceId: 'workspace-1' });
      expect(mocks.provisionTask).toHaveBeenCalledWith('task-1');
    });

    it('reports a failed re-provision and does not activate', async () => {
      mocks.kind = 'idle';
      mocks.store = store({ workspaceObservedStatus: 'missing' });
      mocks.reprovision.mockImplementation(async () => ({
        success: false,
        error: { message: 'Branch is checked out elsewhere' },
      }));
      await render();
      await click('Re-provision');
      expect(mocks.toastError).toHaveBeenCalledWith('Could not re-provision workspace', {
        description: 'Branch is checked out elsewhere',
      });
      expect(mocks.provisionTask).not.toHaveBeenCalled();
    });

    it('shows no actions when the task itself is missing', async () => {
      mocks.kind = 'missing';
      mocks.store = undefined;
      await render();
      expect(text()).toContain('Workspace is missing');
      expect(host.querySelector('button')).toBeNull();
    });
  });

  describe('idle and teardown', () => {
    it('explains an unavailable workspace while the host is offline', async () => {
      mocks.kind = 'idle';
      mocks.hostDisabled = true;
      await render();
      expect(text()).toContain('Workspace is unavailable');
      const reprovision = button('Re-provision')!;
      expect(reprovision.disabled).toBe(true);
      expect(reprovision.title).toBe(mocks.offline);
    });

    it.each(['idle', 'teardown'] as const)('shows a loader while %s', async (kind) => {
      mocks.kind = kind;
      await render();
      expect(text()).toContain('Setting up workspace…');
    });

    it('shows the teardown error', async () => {
      mocks.kind = 'teardown-error';
      mocks.store = store({ phase: 'teardown-error', errorMessage: 'Teardown script failed' });
      await render();
      expect(text()).toContain('Failed to tear down workspace');
      expect(text()).toContain('Teardown script failed');
    });
  });

  describe('ready', () => {
    it('renders the main column and the sidebar', async () => {
      await render();
      expect(host.querySelector('[data-testid="task-main-column"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="task-sidebar"]')).not.toBeNull();
    });

    it.each([
      ['collapsed', () => (mocks.sidebarCollapsed = true)],
      ['zen mode is on', () => (mocks.zen = true)],
    ])('hides the sidebar when %s', async (_label, arrange) => {
      arrange();
      await render();
      expect(host.querySelector('[data-testid="task-main-column"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="task-sidebar"]')).toBeNull();
    });
  });
});
