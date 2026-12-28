/** The loop and the `monitor.status` line of one source: one round at a time, none while paused. */
import type { Clock, TimerHandle } from '@emdash/shared/scheduling';
import type { MonitorStatus } from '../../api/monitor';

export type SourceStatus = MonitorStatus['github'];
export type SourceError = NonNullable<SourceStatus['error']>;

export interface PollRound {
  error: SourceError | null;
  /** The service asked for a longer interval than the source's own. */
  intervalMs?: number;
  /** No request before this time (a rate limit). */
  retryAt?: number;
}

export interface Poller {
  status(): SourceStatus;
  dispose(): Promise<void>;
}

export function createPoller({
  clock,
  intervalMs,
  isPaused,
  poll,
}: {
  clock: Clock;
  intervalMs: number;
  isPaused: () => boolean;
  /** Never rejects for an expected failure; it must stop soon after `signal` aborts. */
  poll: (signal: AbortSignal) => Promise<PollRound>;
}): Poller {
  const stop = new AbortController();
  let lastPollAt: number | null = null;
  let lastOkAt: number | null = null;
  let error: SourceError | null = null;
  let effectiveIntervalMs = intervalMs;
  let timer: TimerHandle | undefined;
  let running = Promise.resolve();

  const round = async () => {
    if (!isPaused()) {
      lastPollAt = clock.now();
      let result: PollRound;
      try {
        result = await poll(stop.signal);
      } catch (cause) {
        if (stop.signal.aborted) return;
        // A bug or a full disk. The cursor did not move, so the next round reads the same again.
        process.stderr.write(`monitor source failed: ${String(cause)}\n`);
        result = { error: 'network' };
      }
      error = result.error;
      if (error === null) lastOkAt = clock.now();
      effectiveIntervalMs = Math.max(
        intervalMs,
        result.intervalMs ?? 0,
        (result.retryAt ?? 0) - clock.now()
      );
    }
    schedule(isPaused() ? intervalMs : effectiveIntervalMs);
  };
  const schedule = (delay: number) => {
    if (stop.signal.aborted) return;
    timer = clock.schedule(delay, () => void (running = round()), { unref: true });
  };
  schedule(0);

  return {
    status: () => ({
      enabled: true,
      paused: isPaused(),
      lastPollAt,
      lastOkAt,
      effectiveIntervalMs,
      error,
      capped: false,
    }),
    async dispose() {
      stop.abort();
      timer?.dispose();
      await running;
    },
  };
}
