import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
  others: 0 as number | null,
  restart: vi.fn(async () => {}),
  confirm: vi.fn(async (_args: { description: string }) => ({ success: false })),
  tmux: undefined as boolean | undefined,
  updateHostSettings: vi.fn(async () => {}),
}));

const machineStore = vi.hoisted(() => ({
  connections: [{ id: 'machine-1', name: 'Development machine' }],
  stateFor: () => 'connected',
  renameConnection: vi.fn(),
  connect: vi.fn(),
  retry: vi.fn(),
  disconnect: vi.fn(),
  deleteConnection: vi.fn(),
}));

// Ninebrains: on here, to cover the Devices tab; factory-dark.test.ts pins the flag off.
vi.mock('@core/primitives/app-identity/api/fork-flags', () => ({ FACTORY_ENABLED: true }));

vi.mock('@emdash/ui/react/components', () => ({
  MachineStatus: () => <span data-machine-status />,
  McpIcon: () => <span data-mcp-icon />,
}));

vi.mock('@core/features/agents/api/browser/client', () => ({
  hostRefFromConnectionId: () => ({ kind: 'remote', connectionId: 'machine-1' }),
}));

vi.mock('@core/features/machines/api/browser/client', () => ({
  getMachinesClient: vi.fn(),
}));

vi.mock('@core/features/machines/contributions/app-stores', () => ({
  getMachinesStore: () => machineStore,
}));

vi.mock('@core/features/mcp/contributions/browser/McpPanel', () => ({
  McpPanel: () => <div>MCP panel</div>,
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => undefined,
  getProjectStore: () => undefined,
}));

vi.mock('@core/features/settings/contributions/browser/agents-page/AgentsPanel', () => ({
  AgentsPanel: () => <div>Agents panel</div>,
}));

vi.mock('@core/features/skills/contributions/browser/SkillsPanel', () => ({
  SkillsPanel: () => <div>Skills panel</div>,
}));

vi.mock('@core/features/workspaces/contributions/browser/workspace-detail-page', () => ({
  WorkspaceDetailPage: () => null,
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => server.confirm,
}));

vi.mock('@core/services/hosts/api', () => ({
  isServerUsable: () => true,
}));

vi.mock('../components/host-settings-card', () => ({
  HostSettingsCard: () => <div>Host settings</div>,
}));

vi.mock('../components/machine-connection-card', () => ({
  MachineConnectionRow: () => <div>System panel</div>,
}));

vi.mock('../components/machine-host-keys', () => ({
  MachineHostKeysRow: () => null,
}));

vi.mock('../components/machine-conversations-list', () => ({
  MachineConversationsList: () => <div>Conversations panel</div>,
}));

vi.mock('../components/machine-resources', () => ({
  ResourceUtilizationRow: () => null,
}));

vi.mock('../components/machine-status-kind', () => ({
  deriveMachineStatusKind: () => 'idle',
}));

vi.mock('../components/machine-system-dependencies', () => ({
  MachineSystemDependenciesCard: () => null,
}));

vi.mock('../components/workspace-server-card', () => ({
  WorkspaceRuntimeRow: ({ actions }: { actions: { restart(): Promise<void> } }) => (
    <button data-restart onClick={() => void actions.restart()} />
  ),
}));

vi.mock('../components/workspaces-list-view', () => ({
  WorkspacesListView: () => <div>Workspaces panel</div>,
}));

// Ninebrains: V-02 has its own test.
vi.mock('../devices/devices-panel', () => ({
  DevicesPanel: ({ machineId }: { machineId: string }) => <div>Devices of {machineId}</div>,
}));

vi.mock('../use-host-server-state', () => ({
  useHostServerState: () => ({
    loading: false,
    state: { kind: 'ready' },
    restart: server.restart,
  }),
}));

vi.mock('../use-other-clients', () => ({
  useOtherClients: () => server.others,
  fetchOtherClients: async () => server.others,
}));

vi.mock('../use-host-settings', () => ({
  useHostSettings: () => ({
    settings: { tmux: server.tmux },
    update: server.updateHostSettings,
  }),
}));

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: { tmuxByDefault: false } }),
}));

vi.mock('../use-machine-metrics', () => ({
  useMachineMetrics: () => undefined,
}));

vi.mock('../use-machine-status-kind', () => ({
  useMachineAvailability: () => undefined,
}));

import { MachineDetailsPage } from './machine-details-page';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('MachineDetailsPage', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('switches machine sections and keeps the panel labelled by the active pill', async () => {
    await act(async () => {
      root.render(
        <MachineDetailsPage
          path={['machine-1']}
          detailId="machine-1"
          openDetail={vi.fn()}
          closeDetail={vi.fn()}
        />
      );
    });

    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const system = tabs.find((tab) => tab.getAttribute('aria-label') === 'System');
    const workspaces = tabs.find((tab) => tab.getAttribute('aria-label') === 'Workspaces');
    const panel = host.querySelector<HTMLElement>('[role="tabpanel"]');

    expect(tabs).toHaveLength(7);
    expect(tabs.at(-1)?.getAttribute('aria-label')).toBe('Devices');
    expect(system?.getAttribute('aria-selected')).toBe('true');
    expect(panel?.getAttribute('aria-labelledby')).toBe('machine-details-panel-tab-system');
    expect(panel?.textContent).toContain('System panel');

    await act(async () => workspaces?.click());

    expect(workspaces?.getAttribute('aria-selected')).toBe('true');
    expect(panel?.getAttribute('aria-labelledby')).toBe('machine-details-panel-tab-workspaces');
    expect(panel?.textContent).toContain('Workspaces panel');

    await act(async () => tabs.at(-1)?.click());
    expect(panel?.textContent).toContain('Devices of machine-1');
  });

  const renderPage = async () => {
    await act(async () => {
      root.render(
        <MachineDetailsPage
          path={['machine-1']}
          detailId="machine-1"
          openDetail={vi.fn()}
          closeDetail={vi.fn()}
        />
      );
    });
  };
  const clickRestart = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-restart]')?.click());
  };

  it('restarts at once when no other computer is connected', async () => {
    server.others = 0;
    await renderPage();
    await clickRestart();
    expect(server.confirm).not.toHaveBeenCalled();
    expect(server.restart).toHaveBeenCalledOnce();
  });

  it.each([
    { others: 1, text: '1 other connection' },
    { others: null, text: 'did not say whether other computers' },
  ])('asks first with $others others and respects Cancel', async ({ others, text }) => {
    server.others = others;
    await renderPage();
    await clickRestart();
    expect(server.confirm.mock.calls[0]?.[0].description).toContain(text);
    expect(server.restart).not.toHaveBeenCalled();

    server.confirm.mockResolvedValueOnce({ success: true });
    await clickRestart();
    expect(server.restart).toHaveBeenCalledOnce();
  });

  it('suggests tmux only while it is off', async () => {
    server.tmux = undefined;
    await renderPage();
    const turnOn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Turn on');
    await act(async () => turnOn?.click());
    expect(server.updateHostSettings).toHaveBeenCalledWith({ tmux: true });

    server.tmux = true;
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderPage();
    expect(host.textContent).not.toContain('Keep sessions running with tmux');
  });
});
