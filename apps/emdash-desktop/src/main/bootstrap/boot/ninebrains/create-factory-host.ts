/**
 * Desktop wiring for the factory host: the one gateway client (N-04), the escalation bridge and the
 * fleet publisher (E-03). `FACTORY_ENABLED` only, and nothing runs until a gateway is set.
 */
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import type { Scope } from '@emdash/shared/concurrency';
import { systemClock } from '@emdash/shared/scheduling';
import { observe, peek } from '@emdash/wire/state';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { powerMonitor } from 'electron';
import {
  factoryHostSettingsSchema,
  type FactoryBudgets,
  type FactoryHostSettings,
} from '@core/features/brain/api/factory-budgets';
import {
  EscalationBridge,
  type EscalationSession,
  type PendingPermission,
} from '@core/features/escalations/node/escalation-bridge';
import type { LocalSignalsService } from '@core/features/escalations/node/local-signals-service';
import { startPoller } from '@core/features/escalations/node/poller';
import { createVerdictRecords } from '@core/features/escalations/node/verdict-records';
import { factoryTaskId } from '@core/features/lanes/api/factory-task';
import {
  createFactoryClient,
  type FactoryClient,
} from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryIdentity,
  createPinnedPhones,
  type FactoryIdentity,
  type PinnedPhones,
} from '@core/features/machines/node/factory-identity/identity';
import type { MissionTask, RowMemory } from '@core/features/mission-control/browser/rows';
import type { AgentStatus } from '@core/primitives/agents/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { conversations, tasks } from '@core/services/app-db/node/schema';
import { acpAgentStatusBridge } from '@main/core/acp/agent-status-bridge';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import { confirmPresence } from '@main/host/presence';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { log } from '@main/lib/logger';
import type { NinebrainsServices } from './create-ninebrains-services';
import { createEscalationPublisher } from './escalation-publisher';
import { buildFleetRows } from './fleet-rows';

export const FLEET_PUBLISH_MS = 10_000;
/** The only attention a phone hears about; never `idle_prompt` (R4-14). */
const QUESTION_TYPES = ['permission_prompt', 'elicitation_dialog'];

type LocalSources = {
  db: AppDb;
  localSignals: Pick<LocalSignalsService, 'notificationType' | 'tasks'>;
};

const sessionColumns = {
  conversationId: conversations.id,
  taskId: tasks.id,
  projectId: tasks.projectId,
  taskName: tasks.name,
  status: conversations.agentStatus,
};

function loadSessions(db: AppDb, conversationIds: string[]) {
  if (conversationIds.length === 0) return Promise.resolve([]);
  return db
    .select(sessionColumns)
    .from(conversations)
    .innerJoin(tasks, eq(conversations.taskId, tasks.id))
    .where(
      and(
        isNull(tasks.archivedAt),
        isNull(tasks.deletedAt),
        inArray(conversations.id, conversationIds)
      )
    );
}

/** The local chat sessions' unanswered permission requests. */
export async function loadPendingPermissions(
  db: AppDb,
  runtimes: Pick<RuntimeBroker, 'client'>
): Promise<PendingPermission[]> {
  const waiting = acpAgentStatusBridge
    .localSessions()
    .filter((session) => session.pendingPermissionCount > 0);
  const sessions = await loadSessions(
    db,
    waiting.map((session) => session.conversationId)
  );
  if (sessions.length === 0) return [];
  const client = await runtimes.client(LOCAL_HOST_REF);
  if (!client.success) throw new Error('the local chat runtime is not available');
  const pending = await Promise.all(
    sessions.map(async ({ status: _, ...session }) => {
      const { conversationId } = session;
      const { data } = await client.data.acp.session.state({ conversationId }, 'state').snapshot();
      return data.pendingPermissions.map(({ requestId, options, bound }) => ({
        ...session,
        requestId,
        options,
        bound,
      }));
    })
  );
  return pending.flat();
}

/** Attended terminal sessions that block on Lucas. A factory job's own session is not attended. */
export async function loadQuestions(
  { db, localSignals }: LocalSources,
  enabled: boolean
): Promise<EscalationSession[]> {
  if (!enabled) return [];
  const blocked = tuiAgentStatusBridge
    .localSessions()
    .filter((session) => session.status === 'running')
    .map((session) => session.conversationId)
    .filter((id) => QUESTION_TYPES.includes(localSignals.notificationType(id) ?? ''));
  return (await loadSessions(db, blocked))
    .filter((row) => row.status === 'awaiting-input' && !row.taskId.startsWith(factoryTaskId('')))
    .map(({ status: _, ...session }) => session);
}

/** Every live task with its conversations, as Mission Control reads them from the stores. */
export async function loadMissionTasks({ db, localSignals }: LocalSources): Promise<MissionTask[]> {
  const rows = await db
    .select({
      ...sessionColumns,
      seen: conversations.agentStatusSeen,
      type: conversations.type,
      lastActivityAt: conversations.lastSessionActivityAt,
    })
    .from(tasks)
    .leftJoin(conversations, eq(conversations.taskId, tasks.id))
    .where(and(isNull(tasks.archivedAt), isNull(tasks.deletedAt)));
  const byId = new Map<string, MissionTask>();
  for (const row of rows) {
    const { taskId: id, projectId, taskName: name, conversationId } = row;
    const task = byId.get(id) ?? { id, projectId, name, conversations: [] };
    byId.set(id, task);
    if (!conversationId) continue;
    const status = (row.status ?? 'idle') as AgentStatus;
    task.conversations.push({
      id: conversationId,
      status,
      seen: row.seen === 1,
      notificationType:
        status === 'awaiting-input' ? localSignals.notificationType(conversationId) : null,
      isAcp: row.type === 'acp',
      lastInteractedAt: row.lastActivityAt ? Date.parse(row.lastActivityAt) : null,
    });
  }
  return [...byId.values()];
}

/** Read at start. No renderer path writes it; the Machines field (V-02) goes through main. */
export const factoryHostSettingsStore = (db: AppDb) =>
  new AppDbKeyValueStore<{ settings: FactoryHostSettings }>(db, 'factory-host', log);

export type FactoryHost = {
  /** The desktop's one factory client. Nobody makes a second. */
  client: FactoryClient;
  identity: FactoryIdentity;
  pinnedPhones: PinnedPhones;
};

/** Resolves to `undefined` without a gateway: the desktop then works alone. */
export async function createFactoryHost(
  deps: LocalSources & {
    scope: Scope;
    runtimes: Pick<RuntimeBroker, 'client'>;
    ninebrains: Pick<NinebrainsServices, 'brain' | 'lanes' | 'factoryGate'>;
    budgets(): Promise<FactoryBudgets>;
    onSettingsChanged(listener: () => void): () => void;
  }
): Promise<FactoryHost | undefined> {
  const { db, scope, runtimes, ninebrains, localSignals } = deps;
  const stored = factoryHostSettingsSchema.safeParse(
    await factoryHostSettingsStore(db).get('settings')
  );
  const gatewayUrl = stored.data?.gatewayUrl;
  if (!gatewayUrl) return undefined;

  const identity = createFactoryIdentity(encryptedAppSecretsStore);
  const pinnedPhones = createPinnedPhones(encryptedAppSecretsStore);
  const client = createFactoryClient({ gatewayUrl, identity, confirmPresence });
  scope.add(() => client.dispose());

  const records = createVerdictRecords(db);
  await records
    .prune()
    .catch((error) => log.warn('factory verdict records not pruned', { error: String(error) }));

  const bridge = new EscalationBridge({
    publisher: createEscalationPublisher(client),
    rpId: client.host,
    pinnedPhone: (deviceId) => pinnedPhones.get(deviceId),
    records,
    permissions: () => loadPendingPermissions(db, runtimes),
    questions: async () => loadQuestions(deps, (await deps.budgets()).notifyAttendedAwaitingInput),
    resolvePermission: async (conversationId, requestId, optionId) => {
      const acp = await runtimes.client(LOCAL_HOST_REF);
      if (!acp.success) return false;
      const input = { conversationId, requestId, optionId };
      return (await acp.data.acp.resolvePermission(input)).success;
    },
    clock: systemClock,
    onError: (error) => log.warn('escalation bridge failed', { error: String(error) }),
  });

  const memory: RowMemory = new Map();
  const { views } = ninebrains.brain;
  const fleet = startPoller({
    task: async () => {
      const taskByLane = new Map(
        peek(views.allJobs).flatMap(({ laneId }) => {
          const lane = laneId ? ninebrains.lanes.getLane(laneId) : undefined;
          return lane ? [[lane.laneId, lane.taskId] as const] : [];
        })
      );
      const rows = buildFleetRows(
        {
          tasks: await loadMissionTasks(deps),
          jobs: peek(views.allJobs),
          taskByLane,
          signals: peek(localSignals.tasks),
          deviceId: await identity.publicKey(),
        },
        memory,
        Date.now()
      );
      const pause = await ninebrains.factoryGate?.load();
      if (!pause) return;
      const idleMs = powerMonitor.getSystemIdleTime() * 1_000;
      const result = await client.api.fleet.publish({ rows, idleMs, pause });
      if (!result.success) throw new Error(`fleet.publish: ${result.error.type}`);
    },
    everyMs: FLEET_PUBLISH_MS,
    clock: systemClock,
    onError: (error) => log.warn('fleet publish failed', { error: String(error) }),
  });

  scope.add(bridge.start());
  scope.add(() => fleet.dispose());
  scope.add(
    client.onConnected(() => {
      bridge.republish();
      fleet.wake();
    })
  );
  scope.add(
    agentStatusService.on('agent:event', () => {
      bridge.wake();
      fleet.wake();
    })
  );
  observe(localSignals.tasks, () => fleet.wake(), { scope });
  observe(views.allJobs, () => fleet.wake(), { scope });
  scope.add(deps.onSettingsChanged(() => fleet.wake()));
  return { client, identity, pinnedPhones };
}
