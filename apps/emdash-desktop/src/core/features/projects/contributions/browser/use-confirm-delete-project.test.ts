import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmDeleteProject } from './use-confirm-delete-project';

const mocks = vi.hoisted(() => ({
  deleteProject: vi.fn(),
  getProjectRemovalMode: vi.fn(),
  open: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => mocks.open }));
vi.mock('@core/features/automations/api/browser/client', () => ({
  getAutomationsClient: async () => ({ list: async () => [] }),
}));
vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({ getProjectRemovalMode: mocks.getProjectRemovalMode }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ deleteProject: mocks.deleteProject }),
}));

function confirm() {
  let removal: Promise<void> | undefined;
  function Probe() {
    removal = useConfirmDeleteProject()({ projectId: 'project-1', projectLabel: 'Project' });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return removal;
}

describe('confirming a project removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteProject.mockResolvedValue(undefined);
  });

  it('keeps the current dialog for a project this computer owns', async () => {
    mocks.getProjectRemovalMode.mockResolvedValue('local');
    mocks.open.mockResolvedValue({ success: true, data: undefined });
    await confirm();
    expect(mocks.open).toHaveBeenCalledWith({
      title: 'Delete project',
      description:
        '"Project" will be deleted. The project folder and worktrees will stay on the filesystem.',
      confirmLabel: 'Delete',
    });
    expect(mocks.deleteProject).toHaveBeenCalledWith('project-1', 'everyone');
  });

  it.each([
    { checked: false, scope: 'this-computer' },
    { checked: true, scope: 'everyone' },
  ])('on a shared host, checked=$checked removes for $scope', async ({ checked, scope }) => {
    mocks.getProjectRemovalMode.mockResolvedValue('shared');
    mocks.open.mockResolvedValue({ success: true, data: { checked } });
    await confirm();
    expect(mocks.open.mock.calls[0]?.[0].checkbox.defaultChecked).toBeUndefined();
    expect(mocks.deleteProject).toHaveBeenCalledWith('project-1', scope);
  });

  it('offers only this computer while the host is offline', async () => {
    mocks.getProjectRemovalMode.mockResolvedValue('unreachable');
    mocks.open.mockResolvedValue({ success: true, data: undefined });
    await confirm();
    expect(mocks.open.mock.calls[0]?.[0]).not.toHaveProperty('checkbox');
    expect(mocks.deleteProject).toHaveBeenCalledWith('project-1', 'this-computer');
  });

  it('reports a refused removal', async () => {
    mocks.getProjectRemovalMode.mockResolvedValue('shared');
    mocks.open.mockResolvedValue({ success: true, data: { checked: true } });
    mocks.deleteProject.mockRejectedValue(new Error('Zephyr is offline.'));
    await confirm();
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not remove "Project"', {
        description: 'Zephyr is offline.',
      })
    );
  });
});
