import { remote, type RemoteModel } from '@emdash/wire/state';
import { brainContract, type BrainJobView } from '@core/features/brain/api';
import { getBrainClient } from '@core/features/brain/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { getEscalationsClient } from '@core/features/escalations/api/client';
import { escalationsContract } from '@core/features/escalations/api/contract';
import type { LocalSignals } from '@core/features/escalations/api/schemas';
import { lanesContract, type LaneBoard } from '@core/features/lanes/api';
import { getLanesClient } from '@core/features/lanes/api/browser/client';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { FACTORY_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { getMissionControlClient } from '../api/browser/client';
import { missionControlContract, type GateLease, type HostState } from '../api/contract';
import {
  buildMissionRows,
  digestLines,
  toMissionJobs,
  type DigestLine,
  type MissionRow,
  type MissionTask,
  type RowMemory,
} from './rows';

let jobsRemote: Promise<RemoteModel<typeof brainContract.allJobs>> | undefined;
let boardRemote: Promise<RemoteModel<typeof lanesContract.board>> | undefined;
let signalsRemote: Promise<RemoteModel<typeof escalationsContract.localSignals>> | undefined;
let hostRemote: Promise<RemoteModel<typeof missionControlContract.host>> | undefined;
let leasesRemote: Promise<RemoteModel<typeof missionControlContract.gateLeases>> | undefined;
const memory: RowMemory = new Map();

const getJobsRemote = () =>
  (jobsRemote ??= getBrainClient().then((client) =>
    remote(brainContract.allJobs, client.allJobs, { lingerMs: 15_000 })
  ));

const getBoardRemote = () =>
  (boardRemote ??= getLanesClient().then((client) =>
    remote(lanesContract.board, client.board, { lingerMs: 15_000 })
  ));

const getSignalsRemote = () =>
  (signalsRemote ??= getEscalationsClient().then((client) =>
    remote(escalationsContract.localSignals, client.localSignals, { lingerMs: 15_000 })
  ));

const getHostRemote = () =>
  (hostRemote ??= getMissionControlClient().then((client) =>
    remote(missionControlContract.host, client.host, { lingerMs: 15_000 })
  ));

const getLeasesRemote = () =>
  (leasesRemote ??= getMissionControlClient().then((client) =>
    remote(missionControlContract.gateLeases, client.gateLeases, { lingerMs: 15_000 })
  ));

/** Null without a gateway, and always with the factory off. */
export const useHostState = (): HostState | null =>
  useRemoteModelState(missionControlContract.host, getHostRemote, undefined, 'state', {
    enabled: FACTORY_ENABLED,
    initialValue: null,
  }).value ?? null;

const NO_LEASES: GateLease[] = [];

/** The gate slots on this Mac held for more than 30 minutes. */
export const useGateLeases = (): GateLease[] =>
  useRemoteModelState(missionControlContract.gateLeases, getLeasesRemote, undefined, 'leases', {
    enabled: FACTORY_ENABLED,
    initialValue: NO_LEASES,
  }).value ?? NO_LEASES;

const NO_JOBS: BrainJobView[] = [];
const NO_BOARD: LaneBoard = { tabs: [] };
const NO_SIGNALS: LocalSignals = {};

/** Call only inside `observer` components: it reads the task and conversation stores. */
function readTasks(): MissionTask[] {
  const tasks: MissionTask[] = [];
  for (const projectId of getProjectManagerStore().projects.keys()) {
    for (const task of getTaskManagerStore(projectId)?.tasks.values() ?? []) {
      if ('archivedAt' in task.data && task.data.archivedAt) continue;
      const conversations =
        conversationRegistry.get(task.data.id)?.conversations.values() ?? [].values();
      tasks.push({
        id: task.data.id,
        projectId,
        name: task.data.name,
        conversations: [...conversations].map((c) => ({
          id: c.data.id,
          status: c.status,
          seen: c.seen,
          notificationType: c.lastNotificationType,
          isAcp: c.data.type === 'acp',
          lastInteractedAt: c.data.lastInteractedAt ? Date.parse(c.data.lastInteractedAt) : null,
        })),
      });
    }
  }
  return tasks;
}

/** Call only inside `observer` components. */
export function useMissionRows(): { rows: MissionRow[]; digest: DigestLine[] } {
  const host = useHostState();
  const jobViews = useRemoteModelState(brainContract.allJobs, getJobsRemote, undefined, 'jobs', {
    initialValue: NO_JOBS,
  });
  const board = useRemoteModelState(lanesContract.board, getBoardRemote, undefined, 'board', {
    initialValue: NO_BOARD,
  });
  const signals = useRemoteModelState(
    escalationsContract.localSignals,
    getSignalsRemote,
    undefined,
    'tasks',
    { initialValue: NO_SIGNALS }
  );
  const taskByLane = new Map(
    (board.value ?? NO_BOARD).tabs.flatMap((tab) =>
      tab.slots.flatMap((lane) => (lane ? [[lane.laneId, lane.taskId] as const] : []))
    )
  );
  const jobs = toMissionJobs(jobViews.value ?? NO_JOBS, taskByLane);
  const rows = buildMissionRows(
    {
      tasks: readTasks(),
      jobs,
      signals: new Map(Object.entries(signals.value ?? NO_SIGNALS)),
      // Without the host its last list is old news, and this Mac's own signals cover its sessions.
      hostEscalations: host?.connection === 'connected' ? host.escalations : undefined,
      loaded: jobViews.ready && board.ready && signals.ready,
    },
    memory,
    Date.now()
  );
  return { rows, digest: digestLines(rows, jobs, host) };
}
