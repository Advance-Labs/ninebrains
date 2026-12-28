import type { Clock, TimerHandle } from '@emdash/shared/scheduling';

export type Poller = {
  /** Runs now, or once more after the current run. */
  wake(): void;
  dispose(): void;
};

/** Runs `task` at once, on every `wake` and every `everyMs`, never twice at the same time. */
export function startPoller(options: {
  task(): Promise<void>;
  everyMs: number;
  clock: Clock;
  onError(error: unknown): void;
}): Poller {
  const { task, everyMs, clock, onError } = options;
  let running = false;
  let again = false;
  let disposed = false;
  let timer: TimerHandle | undefined;
  let lastError = '';

  const wake = () => {
    if (disposed) return;
    again = true;
    if (!running) void run();
  };
  const run = async () => {
    running = true;
    void timer?.dispose();
    while (again && !disposed) {
      again = false;
      try {
        await task();
        lastError = '';
      } catch (error) {
        // An unreachable host fails every run the same way: say it once.
        if (lastError !== String(error)) onError(error);
        lastError = String(error);
      }
    }
    running = false;
    if (!disposed) timer = clock.schedule(everyMs, wake, { unref: true });
  };

  wake();
  return {
    wake,
    dispose() {
      disposed = true;
      void timer?.dispose();
    },
  };
}
