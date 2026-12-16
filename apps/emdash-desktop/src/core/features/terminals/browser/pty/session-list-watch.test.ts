import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';
import { SessionListWatch } from '@core/features/terminals/api/browser/pty/session-list-watch';

function setup(supportsControl: () => Promise<boolean | undefined>) {
  const control = { disconnected: vi.fn(), markUnsupported: vi.fn(), setStalled: vi.fn() };
  let fail: (error: unknown) => void = () => {};
  const subscribe = vi.fn(async (_scope: unknown, failed: typeof fail) => {
    fail = failed;
  });
  const watch = new SessionListWatch({
    label: 'test',
    controls: () => [control as unknown as SessionControl],
    supportsControl,
    subscribe,
    onLost: vi.fn(),
    onFailed: vi.fn(),
  });
  return { watch, control, subscribe, fail: () => fail(new Error('lost')) };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('SessionListWatch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('turns control off for an older server without waiting for its list', async () => {
    const t = setup(async () => false);
    t.watch.start();
    await tick();
    expect(t.control.markUnsupported).toHaveBeenCalledOnce();
    t.fail();
    await tick(60_000);
    expect(t.control.disconnected).not.toHaveBeenCalled();
    expect(t.control.setStalled).not.toHaveBeenCalledWith(true);

    const later = { disconnected: vi.fn(), markUnsupported: vi.fn(), setStalled: vi.fn() };
    t.watch.adopt(later as unknown as SessionControl);
    expect(later.markUnsupported).toHaveBeenCalledOnce();
    t.watch.stop();
  });

  it('accepts an answer that arrives after the list failed', async () => {
    let answer: (supported: boolean) => void = () => {};
    const t = setup(() => new Promise((resolve) => (answer = resolve)));
    t.watch.start();
    t.fail();
    expect(t.control.setStalled).toHaveBeenLastCalledWith(true);
    answer(false);
    await tick();
    expect(t.control.markUnsupported).toHaveBeenCalledOnce();
    expect(t.control.setStalled).toHaveBeenLastCalledWith(false);
    t.watch.stop();
  });

  it('ignores an answer about a connection that is gone', async () => {
    let answer: (supported: boolean) => void = () => {};
    const t = setup(() => new Promise((resolve) => (answer = resolve)));
    t.watch.start();
    t.watch.stop();
    answer(false);
    await tick();
    expect(t.control.markUnsupported).not.toHaveBeenCalled();
  });

  it.each([true, undefined])('never turns control off when the answer is %s', async (answer) => {
    const t = setup(async () => answer);
    t.watch.start();
    await tick();
    t.fail();
    await tick(120_000);
    expect(t.control.markUnsupported).not.toHaveBeenCalled();
    expect(t.control.setStalled).toHaveBeenLastCalledWith(true);
    t.watch.stop();
  });

  it('reports a list that stays silent, and retries on request', async () => {
    const t = setup(async () => true);
    t.watch.start();
    await tick(9_999);
    expect(t.control.setStalled).not.toHaveBeenCalledWith(true);
    await tick(1);
    expect(t.control.setStalled).toHaveBeenLastCalledWith(true);
    t.watch.retry();
    await tick();
    expect(t.subscribe).toHaveBeenCalledTimes(2);
    expect(t.control.setStalled).toHaveBeenLastCalledWith(true);
    t.watch.succeeded();
    expect(t.control.setStalled).toHaveBeenLastCalledWith(false);
    t.watch.stop();
  });
});
