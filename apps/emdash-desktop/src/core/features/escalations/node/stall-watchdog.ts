/**
 * Stall detection (software-factory E-05). A `working` session with no output or status change for
 * a window of awake time and no live child is a first-window stall; after a second window it is a
 * second-window stall. A session holding or waiting for a gate slot counts as busy (E-08).
 */
export const STALL_WINDOW_MS = 15 * 60_000;
/** A tool command can start a moment before the last output the runtime recorded. */
export const CHILD_START_SLACK_MS = 60_000;

export type StallLevel = 'first' | 'second';

export type WorkingSession = {
  conversationId: string;
  pid?: number;
  lastOutputAt?: number;
};

export type HasLiveChild = (session: WorkingSession, startedAfter: number) => Promise<boolean>;

export class StallWatchdog {
  private readonly workingSince = new Map<string, number>();
  private readonly busyAt = new Map<string, number>();
  private resumedAt = 0;

  constructor(private readonly hasLiveChild: HasLiveChild) {}

  /** The machine woke up: every window restarts, so sleep never counts. */
  resume(now: number): void {
    this.resumedAt = now;
  }

  /** `sessions` is every local session that is `working` right now. */
  async check(now: number, sessions: WorkingSession[]): Promise<Map<string, StallLevel>> {
    const ids = new Set(sessions.map((s) => s.conversationId));
    for (const id of this.workingSince.keys()) {
      if (ids.has(id)) continue;
      this.workingSince.delete(id);
      this.busyAt.delete(id);
    }

    const stalls = new Map<string, StallLevel>();
    for (const session of sessions) {
      const id = session.conversationId;
      const since = this.workingSince.get(id) ?? now;
      this.workingSince.set(id, since);
      const activity = Math.max(since, session.lastOutputAt ?? 0);
      if (now - Math.max(activity, this.resumedAt) < STALL_WINDOW_MS) continue;
      if (await this.hasLiveChild(session, activity - CHILD_START_SLACK_MS)) {
        this.busyAt.set(id, now);
        continue;
      }
      const quiet = now - Math.max(activity, this.resumedAt, this.busyAt.get(id) ?? 0);
      if (quiet >= 2 * STALL_WINDOW_MS) stalls.set(id, 'second');
      else if (quiet >= STALL_WINDOW_MS) stalls.set(id, 'first');
    }
    return stalls;
  }
}
