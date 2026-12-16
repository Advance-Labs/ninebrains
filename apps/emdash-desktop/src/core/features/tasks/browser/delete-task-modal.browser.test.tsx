import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteTaskModal } from './delete-task-modal';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  connected: true,
  shared: false,
  unknown: false,
  offline: 'Live actions are unavailable while Zephyr is offline.',
}));

vi.mock('@core/features/projects/contributions/browser/shared-host-edits', () => ({
  isOnSharedHost: () => mocks.shared,
  mayBeOnSharedHost: () => mocks.shared || mocks.unknown,
  sharedHostEditDisabledReason: () =>
    mocks.shared && !mocks.connected ? mocks.offline : undefined,
  otherConnectionsNote: async () => 'There is 1 other connection right now.',
}));
vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => ({ getDeletePreflight: async () => ({ tasks: [] }) }),
}));
vi.mock('@core/features/tasks/api/browser/hooks/useTaskSettings', () => ({
  useTaskSettings: () => ({ deleteBranchByDefault: false }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  taskHostActionAvailability: () => ({ kind: mocks.connected ? 'enabled' : 'disabled' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: mocks.complete, dismiss: vi.fn() }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    getLiveActionDisabledReason: () => mocks.offline,
    defaultLiveActionDisabledReason: mocks.offline,
  },
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('DeleteTaskModal', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.complete.mockReset();
    mocks.connected = true;
    mocks.shared = false;
    mocks.unknown = false;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function open(): Promise<HTMLButtonElement> {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Dialog.Root open>
            <DeleteTaskModal
              projectId="project-1"
              tasks={[{ taskId: 'task-1', taskName: 'Task' }]}
            />
          </Dialog.Root>
        </QueryClientProvider>
      );
    });
    const button = () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Delete'));
    await vi.waitFor(() => expect(button()).toBeDefined());
    return button()!;
  }

  it('says nothing about other computers for a task only this one has', async () => {
    const button = await open();
    expect(button.disabled).toBe(false);
    expect(host.textContent).not.toContain('every computer');
  });

  it('still deletes a local record while a host that was never shared is offline', async () => {
    mocks.connected = false;
    const button = await open();
    expect(button.disabled).toBe(false);
    expect(host.textContent).toContain('The Task record can still be deleted');
  });

  it('says who a delete on a shared host is for, and who else is connected', async () => {
    mocks.shared = true;
    const button = await open();
    expect(button.disabled).toBe(false);
    await vi.waitFor(() =>
      expect(host.textContent).toContain(
        'applies to every computer. There is 1 other connection right now.'
      )
    );
  });

  it('warns, and still deletes, while it is unknown whether the host is shared', async () => {
    mocks.unknown = true;
    const button = await open();
    expect(button.disabled).toBe(false);
    expect(host.textContent).toContain('may be on a shared host');
  });

  it('cannot delete while the shared host is offline, and says why', async () => {
    mocks.shared = true;
    mocks.connected = false;
    const button = await open();
    expect(button.disabled).toBe(true);
    expect(host.textContent).toContain(mocks.offline);
    expect(host.textContent).not.toContain('can still be deleted');
    await act(async () => button.click());
    expect(mocks.complete).not.toHaveBeenCalled();
  });
});
