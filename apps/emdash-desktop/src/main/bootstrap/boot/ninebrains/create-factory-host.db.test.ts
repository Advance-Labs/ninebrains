import type { AcpPermissionRequest } from '@emdash/core/runtimes/acp/api';
import { fleetRowSchema } from '@emdash/core/runtimes/factory/api';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { cell } from '@emdash/wire/state';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrainJobView } from '@core/features/brain/api';
import type { LocalSignals } from '@core/features/escalations/api/schemas';
import { factoryTaskId } from '@core/features/lanes/api/factory-task';
import type { AppDb } from '@core/services/app-db/node/db';
import { conversations, projects, tasks } from '@core/services/app-db/node/schema';
import { acpAgentStatusBridge } from '@main/core/acp/agent-status-bridge';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import {
  createFactoryHost,
  factoryHostSettingsStore,
  loadMissionTasks,
  loadPendingPermissions,
  loadQuestions,
} from './create-factory-host';
import { buildFleetRows } from './fleet-rows';

const createFactoryClient = vi.hoisted(() => vi.fn());
vi.mock('@core/features/machines/node/factory-identity/client', () => ({ createFactoryClient }));
vi.mock('electron', () => ({ powerMonitor: { getSystemIdleTime: () => 42 } }));
vi.mock('@main/host/presence', () => ({ confirmPresence: async () => true }));
vi.mock('@main/host/secrets/encrypted-app-secrets-store', () => ({
  encryptedAppSecretsStore: { getSecret: async () => null, setSecret: async () => {} },
}));

let db: AppDb;
let close: () => unknown;
const types = new Map<string, string>();
const localSignals = {
  notificationType: (id: string) => types.get(id) ?? null,
  tasks: cell<LocalSignals>({}),
};

beforeEach(async () => {
  const fixture = await openFixture('empty');
  ({ db } = fixture);
  close = () => fixture.close();
  await db.insert(projects).values({ id: 'p1', name: 'p' });
});
afterEach(async () => {
  types.clear();
  vi.restoreAllMocks();
  await close();
});

type TaskFields = { id?: string; archivedAt?: string };
async function addSession(id: string, agentStatus: string, task: TaskFields = {}) {
  const taskId = task.id ?? `task-${id}`;
  await db
    .insert(tasks)
    .values({ projectId: 'p1', name: taskId, status: 'in_progress', ...task, id: taskId });
  await db.insert(conversations).values({ id, projectId: 'p1', taskId, title: id, agentStatus });
}

it('asks only for attended terminal sessions that block, never for a finished turn', async () => {
  const cases: [id: string, status: string, type: string | null, task?: TaskFields][] = [
    ['permission', 'awaiting-input', 'permission_prompt'],
    ['dialog', 'awaiting-input', 'elicitation_dialog'],
    ['idle', 'awaiting-input', 'idle_prompt'],
    ['done', 'completed', null],
    ['unknown', 'awaiting-input', null],
    ['answered', 'working', 'permission_prompt'],
    ['factory', 'awaiting-input', 'permission_prompt', { id: factoryTaskId('j1') }],
    ['exited', 'awaiting-input', 'permission_prompt'],
  ];
  for (const [id, status, type, task] of cases) {
    await addSession(id, status, task);
    if (type) types.set(id, type);
  }
  vi.spyOn(tuiAgentStatusBridge, 'localSessions').mockReturnValue(
    cases.map(([conversationId]) => ({
      conversationId,
      status: conversationId === 'exited' ? 'exited' : 'running',
    })) as ReturnType<typeof tuiAgentStatusBridge.localSessions>
  );
  const ids = async (enabled: boolean) =>
    (await loadQuestions({ db, localSignals }, enabled)).map((q) => q.conversationId).sort();
  expect(await ids(true)).toEqual(['dialog', 'permission']);
  expect(await ids(false)).toEqual([]);
});

it('reads the pending permissions of local chat sessions, and fails when it cannot', async () => {
  await addSession('c1', 'awaiting-input');
  await addSession('c2', 'working');
  vi.spyOn(acpAgentStatusBridge, 'localSessions').mockReturnValue([
    { conversationId: 'c1', pendingPermissionCount: 1 },
    { conversationId: 'c2', pendingPermissionCount: 0 },
  ] as ReturnType<typeof acpAgentStatusBridge.localSessions>);
  const pendingPermissions = [
    { requestId: 'r1', options: [] },
  ] as unknown as AcpPermissionRequest[];
  const state = vi.fn(() => ({ snapshot: async () => ({ data: { pendingPermissions } }) }));
  const client = vi.fn(async () => ok({ acp: { session: { state } } }));
  expect(await loadPendingPermissions(db, { client } as never)).toMatchObject([
    { conversationId: 'c1', taskId: 'task-c1', projectId: 'p1', requestId: 'r1' },
  ]);
  expect(state.mock.calls).toEqual([[{ conversationId: 'c1' }, 'state']]);
  const gone = { client: async () => ({ success: false }) };
  await expect(loadPendingPermissions(db, gone as never)).rejects.toThrow();
});

it('publishes the rows Mission Control shows, with what the host needs to derive them', async () => {
  await addSession('c1', 'awaiting-input');
  await addSession('old', 'working', { archivedAt: '2026-01-01' });
  types.set('c1', 'permission_prompt');
  const job = {
    id: 'j1',
    projectId: 'p1',
    title: 'Fix it',
    state: 'done',
    laneId: null,
    attempts: 1,
    reason: null,
    gates: [],
    createdByBrain: null,
    updatedAt: 5,
    proposed: false,
    taskId: factoryTaskId('j1'),
    landing: { state: 'ready', ci: 'green', tier: 'low', reason: null, repo: 'a/b', prNumber: 7 },
  } as unknown as BrainJobView;
  const signals: LocalSignals = {
    'task-c1': {
      projectId: 'p1',
      taskId: 'task-c1',
      stall: 'first',
      stalledConversationIds: ['c1'],
      permissionConversationIds: [],
    },
  };
  const rows = buildFleetRows(
    {
      tasks: await loadMissionTasks({ db, localSignals }),
      jobs: [job],
      taskByLane: new Map(),
      signals,
      deviceId: 'mac',
    },
    new Map(),
    1_000
  );
  expect(rows.map((row) => fleetRowSchema.parse(row))).toEqual(rows);
  expect(rows).toMatchObject([
    {
      id: 'task-c1',
      group: 'needs_you',
      sourceDeviceId: 'mac',
      signals: {
        agent: { status: 'awaiting-input', notificationType: 'permission_prompt', seen: true },
        stall: 'first',
      },
    },
    {
      id: 'job:j1',
      group: 'ready_for_review',
      signals: { job: { state: 'done' }, landing: { state: 'ready', ci: 'green' } },
      pr: { number: 7, url: 'https://github.com/a/b/pull/7', ci: 'green' },
    },
  ]);
});

it('does nothing without a gateway', async () => {
  const scope = createScope({ label: 'test' });
  const runtimes = { client: vi.fn() };
  const service = await createFactoryHost({ db, scope, runtimes, localSignals } as never);
  expect(service.current()).toBeUndefined();
  expect(runtimes.client).not.toHaveBeenCalled();
  await scope.dispose();
});

it('publishes the fleet with the idle time and the stored Pause, and again on a change', async () => {
  await factoryHostSettingsStore(db).setOrThrow('settings', {
    machineId: 'm1',
    gatewayUrl: 'https://nb.example.ts.net',
  });
  await addSession('c1', 'working');
  const publish = vi.fn(async (_input: unknown) => ok());
  const client = {
    host: 'nb.example.ts.net',
    api: { fleet: { publish }, escalations: { verdicts: null } },
    onConnected: () => () => {},
    dispose: vi.fn(),
  };
  // The bridge has its own test; here it only needs a subscription that never answers.
  client.api.escalations.verdicts = {
    state: () => ({ attach: () => new Promise(() => {}), snapshot: () => new Promise(() => {}) }),
  } as never;
  createFactoryClient.mockReturnValue(client);
  const pause = { paused: true, reason: 'lunch', at: 1, source: 'user' as const };
  const scope = createScope({ label: 'test' });
  const signals = { ...localSignals, tasks: cell<LocalSignals>({}) };
  const service = await createFactoryHost({
    db,
    scope,
    localSignals: signals,
    runtimes: { client: vi.fn() },
    ninebrains: {
      brain: { views: { allJobs: cell<BrainJobView[]>([]) } },
      lanes: { getLane: () => undefined },
      factoryGate: { load: async () => pause },
    },
    budgets: async () => ({ notifyAttendedAwaitingInput: true }),
    onSettingsChanged: () => () => {},
  } as never);
  expect(service.current()?.client.host).toBe(client.host);
  await vi.waitFor(() => expect(publish).toHaveBeenCalled());
  expect(publish.mock.calls[0]![0]).toMatchObject({
    rows: [{ id: 'task-c1', group: 'working' }],
    idleMs: 42_000,
    pause,
  });

  const before = publish.mock.calls.length;
  signals.tasks.set({
    'task-c1': {
      projectId: 'p1',
      taskId: 'task-c1',
      stall: 'second',
      stalledConversationIds: ['c1'],
      permissionConversationIds: [],
    },
  });
  await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThan(before));
  expect(publish.mock.calls.at(-1)![0]).toMatchObject({ rows: [{ signals: { stall: 'second' } }] });
  await scope.dispose();
  expect(client.dispose).toHaveBeenCalled();
});
