import { describe, expect, it } from 'vitest';
import { STALL_WINDOW_MS, StallWatchdog, type WorkingSession } from './stall-watchdog';

const MIN = 60_000;
const session: WorkingSession = { conversationId: 'c1', pid: 100, lastOutputAt: 0 };

describe('StallWatchdog', () => {
  it('is first-window at 15 minutes of silence and second-window at 30', async () => {
    const watchdog = new StallWatchdog(async () => false);
    expect(await watchdog.check(0, [session])).toEqual(new Map());
    expect(await watchdog.check(15 * MIN - 1, [session])).toEqual(new Map());
    expect((await watchdog.check(15 * MIN, [session])).get('c1')).toBe('first');
    expect((await watchdog.check(30 * MIN, [session])).get('c1')).toBe('second');
  });

  it('restarts on new output and forgets a session that stops working', async () => {
    const watchdog = new StallWatchdog(async () => false);
    await watchdog.check(0, [session]);
    const spoke = { ...session, lastOutputAt: 14 * MIN };
    expect(await watchdog.check(20 * MIN, [spoke])).toEqual(new Map());
    await watchdog.check(21 * MIN, []);
    expect(await watchdog.check(50 * MIN, [spoke])).toEqual(new Map());
  });

  it('raises nothing while a child runs, and counts from when it ended', async () => {
    let running = true;
    const watchdog = new StallWatchdog(async () => running);
    await watchdog.check(0, [session]);
    expect(await watchdog.check(40 * MIN, [session])).toEqual(new Map());
    running = false;
    expect(await watchdog.check(40 * MIN + STALL_WINDOW_MS - 1, [session])).toEqual(new Map());
    expect((await watchdog.check(40 * MIN + STALL_WINDOW_MS, [session])).get('c1')).toBe('first');
  });

  it('raises nothing on resume from a one hour sleep', async () => {
    const watchdog = new StallWatchdog(async () => false);
    await watchdog.check(0, [session]);
    watchdog.resume(60 * MIN);
    expect(await watchdog.check(60 * MIN, [session])).toEqual(new Map());
    expect((await watchdog.check(75 * MIN, [session])).get('c1')).toBe('first');
  });
});
