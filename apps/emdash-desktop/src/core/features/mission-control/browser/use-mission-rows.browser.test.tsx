import { ok } from '@emdash/shared';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { escalationsContract } from '@core/features/escalations/api/contract';
import type { LocalSignals } from '@core/features/escalations/api/schemas';
import { missionControlContract, type GateLease, type HostState } from '../api/contract';
import { escalation, hostState } from '../testing/host-fixture';
import { useGateLeases, useMissionRows } from './use-mission-rows';

const tasks = cell<LocalSignals>({});
const localSignals = expose(escalationsContract.localSignals, { tasks });
const wire = createTestWire(
  escalationsContract,
  { localSignals, setFocusedTask: async () => ok<void>() },
  { validate: 'full' }
);

const state = cell<HostState | null>(null);
const host = expose(missionControlContract.host, { state });
const leases = cell<GateLease[]>([]);
const gateLeases = expose(missionControlContract.gateLeases, { leases });
vi.mock('@core/primitives/app-identity/api/fork-flags', async (original) => ({
  ...(await original<object>()),
  FACTORY_ENABLED: true,
}));
vi.mock('../api/browser/client', () => ({
  getMissionControlClient: async () => hostWire.client,
}));

const hostWire = createTestWire(
  defineContract({
    host: missionControlContract.host,
    gateLeases: missionControlContract.gateLeases,
  }),
  { host, gateLeases },
  { validate: 'full' }
);
const never = () => new Promise<never>(() => {});
vi.mock('@core/features/brain/api/browser/client', () => ({ getBrainClient: () => never() }));
vi.mock('@core/features/lanes/api/browser/client', () => ({ getLanesClient: () => never() }));
vi.mock('@core/features/escalations/api/client', () => ({
  getEscalationsClient: async () => wire.client,
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({
      conversations: new Map([
        ['c1', { data: { id: 'c1', type: 'pty' }, status: 'working', seen: true }],
      ]),
    }),
  },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ projects: new Map([['p1', {}]]) }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => ({ tasks: new Map([['t1', { data: { id: 't1', name: 'Fix' } }]]) }),
}));

const Rows = observer(function Rows() {
  return useMissionRows().rows.map((r) =>
    [r.id, r.group, r.stall, ...r.stalledConversationIds].join(' ')
  );
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  await host.dispose();
  await gateLeases.dispose();
  await hostWire.dispose();
  await localSignals.dispose();
  await wire.dispose();
});

it('shows a stall from the escalations live model on the row of its task', async () => {
  const view = document.createElement('div');
  const root = createRoot(view);
  await act(async () => root.render(<Rows />));
  expect(view.textContent).toBe('t1 working ');

  tasks.set({
    t1: {
      projectId: 'p1',
      taskId: 't1',
      stall: 'second',
      // Not the conversation that decides the row's state.
      stalledConversationIds: ['c2'],
      permissionConversationIds: [],
    },
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(view.textContent).toBe('t1 needs_you second c2');
  });
  act(() => root.unmount());
});

it('takes a request out of Needs you once the host is gone or the phone has answered it', async () => {
  tasks.set({});
  const view = document.createElement('div');
  const root = createRoot(view);
  await act(async () => root.render(<Rows />));
  const shows = (text: string) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(view.textContent).toBe(text);
    });
  const { subject } = escalation('question');
  const asked = escalation('question', {
    subject: { ...subject, taskId: 't1' },
    expiresAt: Date.now() + 60_000,
  });
  state.set(hostState({ escalations: [asked] }));
  await shows('t1 needs_you ');
  // The host's last list is old news once it is gone: this Mac knows its own sessions.
  state.set(hostState({ connection: 'unreachable', escalations: [asked] }));
  await shows('t1 working ');
  state.set(hostState({ escalations: [asked] }));
  await shows('t1 needs_you ');
  state.set(hostState({ escalations: [{ ...asked, state: 'answered' }] }));
  await shows('t1 working ');
  act(() => root.unmount());
});

it('names the gate slots this Mac reports, also without a host', async () => {
  state.set(null);
  const Leases = () => useGateLeases().map((lease) => `${lease.pid} ${lease.folder}`);
  const view = document.createElement('div');
  const root = createRoot(view);
  await act(async () => root.render(<Leases />));
  expect(view.textContent).toBe('');
  leases.set([{ id: '0:1', pid: 7, folder: 'fix-login' }]);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(view.textContent).toBe('7 fix-login');
  });
  act(() => root.unmount());
});
