import { ManualClock } from '@emdash/shared/testing';
import { expect, it, vi } from 'vitest';
import { startPoller } from './poller';

it('runs at once, on a wake and on its period, one run at a time, and reports a failure once', async () => {
  const clock = new ManualClock(0);
  const onError = vi.fn();
  let finish = () => {};
  const task = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const poller = startPoller({ task, everyMs: 10_000, clock, onError });
  const runs = (count: number) => vi.waitFor(() => expect(task).toHaveBeenCalledTimes(count));
  await runs(1);

  poller.wake();
  poller.wake();
  expect(task).toHaveBeenCalledTimes(1); // still running
  finish();
  await runs(2); // both wakes are one more run
  finish();
  await vi.waitFor(async () => {
    await clock.advanceBy(10_000);
    expect(task).toHaveBeenCalledTimes(3);
  });
  finish();

  task.mockRejectedValue(new Error('offline'));
  await vi.waitFor(async () => {
    await clock.advanceBy(10_000);
    expect(task.mock.calls.length).toBeGreaterThan(5);
  });
  expect(onError).toHaveBeenCalledOnce();

  poller.dispose();
  const { length } = task.mock.calls;
  await clock.advanceBy(60_000);
  poller.wake();
  expect(task).toHaveBeenCalledTimes(length);
});
