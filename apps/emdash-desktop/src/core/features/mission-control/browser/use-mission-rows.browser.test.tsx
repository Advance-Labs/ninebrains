import { ok } from '@emdash/shared';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { escalationsContract } from '@core/features/escalations/api/contract';
import type { LocalSignals } from '@core/features/escalations/api/schemas';
import { useMissionRows } from './use-mission-rows';

const tasks = cell<LocalSignals>({});
const localSignals = expose(escalationsContract.localSignals, { tasks });
const wire = createTestWire(
  escalationsContract,
  { localSignals, setFocusedTask: async () => ok<void>() },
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
afterEach(async () => {
  await localSignals.dispose();
  await wire.dispose();
});

it('shows a stall from the escalations live model on the row of its task', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<Rows />));
  expect(host.textContent).toBe('t1 working ');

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
    expect(host.textContent).toBe('t1 needs_you second c2');
  });
  act(() => root.unmount());
});
