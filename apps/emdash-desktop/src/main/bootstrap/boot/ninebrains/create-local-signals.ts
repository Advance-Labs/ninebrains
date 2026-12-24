/** Desktop wiring for the E-05 local signals (features/escalations). Mission Control only. */
import type { Scope } from '@emdash/shared/concurrency';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { powerMonitor } from 'electron';
import { APP_IDENTITY } from '@core/features/brain/node/dispatcher';
import { createLiveChildProbe } from '@core/features/escalations/node/live-child';
import { LocalSignalsService } from '@core/features/escalations/node/local-signals-service';
import {
  isHoldingLease,
  processStartTime,
} from '@core/features/gates/node/capabilities/command-slots';
import type { AppDb } from '@core/services/app-db/node/db';
import { conversations, tasks } from '@core/services/app-db/node/schema';
import type { PublishNotification } from '@core/services/notifications/api/schemas';
import { acpAgentStatusBridge } from '@main/core/acp/agent-status-bridge';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import { isAppFocused } from '@main/host/window';
import { log } from '@main/lib/logger';
import type { NinebrainsServices } from './create-ninebrains-services';

export function createLocalSignals(deps: {
  db: AppDb;
  scope: Scope;
  ninebrains: Pick<NinebrainsServices, 'brain' | 'lanes'>;
  publish(notification: PublishNotification): void;
}): LocalSignalsService {
  const service = new LocalSignalsService({
    loadConversations: async (extraIds) => {
      const rows = await deps.db
        .select({
          conversationId: conversations.id,
          taskId: tasks.id,
          projectId: tasks.projectId,
          taskName: tasks.name,
          status: conversations.agentStatus,
        })
        .from(conversations)
        .innerJoin(tasks, eq(conversations.taskId, tasks.id))
        .where(
          and(
            isNull(tasks.archivedAt),
            isNull(tasks.deletedAt),
            or(
              inArray(conversations.agentStatus, ['working', 'awaiting-input', 'error']),
              inArray(conversations.id, extraIds)
            )
          )
        );
      return rows.map((row) => ({
        ...row,
        status: (row.status ?? 'idle') as
          | 'working'
          | 'idle'
          | 'awaiting-input'
          | 'error'
          | 'completed',
      }));
    },
    localSessions: () => [
      ...tuiAgentStatusBridge.localSessions().filter((s) => s.status === 'running'),
      ...acpAgentStatusBridge.localSessions(),
    ],
    pendingPermissionIds: () =>
      acpAgentStatusBridge
        .localSessions()
        .filter((s) => s.pendingPermissionCount > 0)
        .map((s) => s.conversationId),
    hasLiveChild: createLiveChildProbe({ startTime: processStartTime, isHolding: isHoldingLease }),
    // The task comes from lane state in main, never from the job record (SEC-18).
    blockedJobs: () =>
      deps.ninebrains.brain.brain.listJobs(APP_IDENTITY, { states: ['blocked'] }).flatMap((job) => {
        const lane = job.laneId ? deps.ninebrains.lanes.getLane(job.laneId) : undefined;
        if (!lane) return [];
        const { projectId, taskId, conversationId } = lane;
        return [{ projectId, taskId, conversationId, title: job.title }];
      }),
    isAppFocused,
    publish: deps.publish,
    onError: (error) => log.warn('local signals failed', { error: String(error) }),
  });

  const resume = () => service.resume();
  powerMonitor.on('resume', resume);
  deps.scope.add(() => {
    powerMonitor.off('resume', resume);
  });
  deps.scope.add(agentStatusService.on('agent:event', (event) => service.onAgentEvent(event)));
  deps.scope.add(service.start());
  return service;
}
