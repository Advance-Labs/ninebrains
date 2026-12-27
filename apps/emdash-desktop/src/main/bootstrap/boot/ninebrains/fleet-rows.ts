/** Mission Control's rows (V-01) as `fleet.publish` carries them. */
import { fleetRowSchema, type FleetRow } from '@emdash/core/runtimes/factory/api';
import type { BrainJobView } from '@core/features/brain/api';
import type { LocalSignals } from '@core/features/escalations/api/schemas';
// Pure, despite its folder: the phone and Mission Control must not disagree on a row.
import {
  buildMissionRows,
  toMissionJobs,
  type MissionTask,
  type RowMemory,
} from '@core/features/mission-control/browser/rows';

export function buildFleetRows(
  input: {
    tasks: MissionTask[];
    jobs: readonly BrainJobView[];
    taskByLane: ReadonlyMap<string, string>;
    signals: LocalSignals;
    deviceId: string;
  },
  memory: RowMemory,
  now: number
): FleetRow[] {
  const jobs = toMissionJobs(input.jobs, input.taskByLane);
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const conversations = new Map(
    input.tasks.flatMap((task) => task.conversations.map((c) => [c.id, c] as const))
  );
  const signals = new Map(Object.entries(input.signals));
  return buildMissionRows({ tasks: input.tasks, jobs, signals, loaded: true }, memory, now).map(
    (row) => {
      const job = row.jobId ? jobById.get(row.jobId) : undefined;
      const agent = row.conversationId ? conversations.get(row.conversationId) : undefined;
      return {
        id: row.id,
        name: row.name,
        activity: row.activity,
        group: row.group,
        signal: row.signal,
        sinceMs: row.since,
        signals: {
          job: job ? { state: job.state, proposed: job.proposed } : null,
          agent: agent
            ? { status: agent.status, notificationType: agent.notificationType, seen: agent.seen }
            : null,
          landing: job?.landing ? { state: job.landing.state, ci: job.landing.ci } : null,
          stall: row.stall,
        },
        pr: row.pr && { ...row.pr, ci: row.ci ?? 'none' },
        diff: null,
        tier: fleetRowSchema.shape.tier.catch(null).parse(row.tier),
        escalationIds: [], // the host fills it in from its own escalations
        sourceDeviceId: input.deviceId,
        receivedAt: null,
      };
    }
  );
}
