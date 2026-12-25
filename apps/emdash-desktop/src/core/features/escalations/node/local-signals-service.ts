/**
 * E-05 local signals: stalls and pending ACP permissions, held in memory, plus Mission Control's
 * one notification per entry into Needs you, blocked jobs included (gates `job-blocked.ts` stays
 * quiet for those).
 */
import { deriveFleetGroup, type FleetSignals } from '@emdash/core/runtimes/factory/api';
import { cell, peek } from '@emdash/wire/state';
import type { AgentEvent } from '@core/primitives/agents/api';
import { NEEDS_YOU_NOTIFICATION_KIND } from '@core/services/notifications/api/routing';
import type { PublishNotification } from '@core/services/notifications/api/schemas';
import type { LocalSignals } from '../api/schemas';
import { StallWatchdog, type HasLiveChild, type WorkingSession } from './stall-watchdog';

export const LOCAL_SIGNALS_TICK_MS = 5_000;
/** A gap this long between ticks means the machine slept. */
const SLEEP_GAP_MS = 60_000;

type AgentStatus = NonNullable<FleetSignals['agent']>['status'];

export type ConversationRow = {
  conversationId: string;
  taskId: string;
  projectId: string;
  taskName: string;
  status: AgentStatus;
};

/** A blocked Brain job and the task its lane works in. */
export type BlockedJob = {
  taskId: string;
  projectId: string;
  conversationId: string;
  title: string;
};

export type LocalSignalsDeps = {
  blockedJobs(): BlockedJob[];
  /** Conversations of live tasks that are working, waiting or failed, plus the given ids. */
  loadConversations(extraIds: string[]): Promise<ConversationRow[]>;
  /** Local sessions only: host sessions are not watched. */
  localSessions(): WorkingSession[];
  /** Conversation ids with an unanswered ACP permission request. */
  pendingPermissionIds(): string[];
  hasLiveChild: HasLiveChild;
  isAppFocused(): boolean;
  publish(notification: PublishNotification): void;
  onError(error: unknown): void;
  now?: () => number;
};

export class LocalSignalsService {
  readonly tasks = cell<LocalSignals>({});
  private readonly watchdog: StallWatchdog;
  private readonly notificationTypes = new Map<string, string>();
  private needsYou: Set<string> | null = null;
  private focusedTaskId: string | null = null;
  private lastTickAt: number | null = null;
  private ticking = false;
  private readonly now: () => number;

  constructor(private readonly deps: LocalSignalsDeps) {
    this.watchdog = new StallWatchdog(deps.hasLiveChild);
    this.now = deps.now ?? Date.now;
  }

  start(): () => void {
    const timer = setInterval(() => void this.tick(), LOCAL_SIGNALS_TICK_MS);
    return () => clearInterval(timer);
  }

  onAgentEvent(event: AgentEvent): void {
    const type = event.type === 'notification' ? event.payload.notificationType : undefined;
    if (type) this.notificationTypes.set(event.conversationId, type);
    else this.notificationTypes.delete(event.conversationId);
  }

  setFocusedTask(taskId: string | null): void {
    this.focusedTaskId = taskId;
  }

  resume(): void {
    this.watchdog.resume(this.now());
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.evaluate();
    } catch (error) {
      this.deps.onError(error);
    } finally {
      this.ticking = false;
    }
  }

  private async evaluate(): Promise<void> {
    const now = this.now();
    if (this.lastTickAt !== null && now - this.lastTickAt > SLEEP_GAP_MS) {
      this.watchdog.resume(now);
    }
    this.lastTickAt = now;

    const permissions = new Set(this.deps.pendingPermissionIds());
    const rows = await this.deps.loadConversations([...permissions]);
    const working = new Set(
      rows.filter((r) => r.status === 'working').map((r) => r.conversationId)
    );
    const stalls = await this.watchdog.check(
      now,
      this.deps
        .localSessions()
        .filter((s) => working.has(s.conversationId) && !permissions.has(s.conversationId))
    );

    const signals: LocalSignals = {};
    type Entry = Omit<BlockedJob, 'title'> & { title: string; body: string };
    const needsYou = new Map<string, Entry>();
    for (const row of rows) {
      const pending = permissions.has(row.conversationId);
      const stall = stalls.get(row.conversationId) ?? null;
      if (pending || stall) {
        const signal = (signals[row.taskId] ??= {
          projectId: row.projectId,
          taskId: row.taskId,
          stall: null,
          stalledConversationIds: [],
          permissionConversationIds: [],
        });
        if (pending) signal.permissionConversationIds.push(row.conversationId);
        if (stall && signal.stall !== stall && signal.stall !== 'second') {
          signal.stall = stall;
          signal.stalledConversationIds = [];
        }
        if (stall && signal.stall === stall) signal.stalledConversationIds.push(row.conversationId);
      }

      const notificationType = this.notificationTypes.get(row.conversationId) ?? null;
      const derived = deriveFleetGroup({
        now,
        previousGroup: null,
        receivedAt: null,
        job: null,
        landing: null,
        agent: { status: row.status, notificationType, seen: true },
        stall,
        escalations: pending ? [{ kind: 'permission', state: 'open', urgency: 'normal' }] : [],
      });
      if (derived?.group !== 'needs_you' || needsYou.has(row.taskId)) continue;
      const body = pending
        ? 'Your agent needs a permission'
        : row.status === 'error'
          ? 'Your agent hit an error'
          : stall === 'second'
            ? 'Your agent has stalled'
            : 'Your agent is waiting for input';
      needsYou.set(row.taskId, { ...row, title: row.taskName, body });
    }
    for (const job of this.deps.blockedJobs()) {
      const derived = deriveFleetGroup({
        now,
        previousGroup: null,
        receivedAt: null,
        job: { state: 'blocked', proposed: false },
        landing: null,
        agent: null,
        stall: null,
        escalations: [],
      });
      if (derived?.group !== 'needs_you' || needsYou.has(job.taskId)) continue;
      needsYou.set(job.taskId, { ...job, body: 'A job is blocked' });
    }

    if (JSON.stringify(peek(this.tasks)) !== JSON.stringify(signals)) this.tasks.set(signals);

    // The first pass only records what was already waiting before the app started.
    const previous = this.needsYou;
    this.needsYou = new Set(needsYou.keys());
    if (!previous) return;
    for (const [taskId, { projectId, conversationId, title, body }] of needsYou) {
      if (previous.has(taskId)) continue;
      if (this.deps.isAppFocused() && this.focusedTaskId === taskId) continue;
      const target = { projectId, taskId, conversationId };
      this.deps.publish({
        kind: NEEDS_YOU_NOTIFICATION_KIND,
        groupKey: `needs-you:${taskId}`,
        dedupeKey: `needs-you:${taskId}:${now}`,
        title,
        body,
        sound: 'needs_attention',
        target: { kind: 'task', ...target },
        source: { kind: 'conversation', ...target },
      });
    }
  }
}
