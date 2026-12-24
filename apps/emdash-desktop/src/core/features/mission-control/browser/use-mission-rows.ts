import { remote, type RemoteModel } from '@emdash/wire/state';
import { brainContract, type BrainJobView } from '@core/features/brain/api';
import { getBrainClient } from '@core/features/brain/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { lanesContract, type LaneBoard } from '@core/features/lanes/api';
import { getLanesClient } from '@core/features/lanes/api/browser/client';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { localSignals } from './local-signals';
import {
  buildMissionRows,
  digestLines,
  type DigestLine,
  type MissionRow,
  type MissionTask,
  type RowMemory,
} from './rows';

let jobsRemote: Promise<RemoteModel<typeof brainContract.allJobs>> | undefined;
let boardRemote: Promise<RemoteModel<typeof lanesContract.board>> | undefined;
const memory: RowMemory = new Map();

const getJobsRemote = () =>
  (jobsRemote ??= getBrainClient().then((client) =>
    remote(brainContract.allJobs, client.allJobs, { lingerMs: 15_000 })
  ));

const getBoardRemote = () =>
  (boardRemote ??= getLanesClient().then((client) =>
    remote(lanesContract.board, client.board, { lingerMs: 15_000 })
  ));

const NO_JOBS: BrainJobView[] = [];
const NO_BOARD: LaneBoard = { tabs: [] };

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
  const jobViews = useRemoteModelState(brainContract.allJobs, getJobsRemote, undefined, 'jobs', {
    initialValue: NO_JOBS,
  });
  const board = useRemoteModelState(lanesContract.board, getBoardRemote, undefined, 'board', {
    initialValue: NO_BOARD,
  });
  const taskByLane = new Map(
    (board.value ?? NO_BOARD).tabs.flatMap((tab) =>
      tab.slots.flatMap((lane) => (lane ? [[lane.laneId, lane.taskId] as const] : []))
    )
  );
  const jobs = (jobViews.value ?? NO_JOBS).map((job) => ({
    ...job,
    taskId: (job.laneId && taskByLane.get(job.laneId)) || null,
  }));
  const rows = buildMissionRows(
    {
      tasks: readTasks(),
      jobs,
      stalls: new Map(localSignals.stalls),
      escalations: new Map(localSignals.escalations),
      loaded: jobViews.ready && board.ready,
    },
    memory,
    Date.now()
  );
  return { rows, digest: digestLines(rows, jobs) };
}
