import type { SessionController } from '@emdash/core/primitives/session-control/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';

const ME = { viewerId: 'me', label: 'Windows PC' };
const OTHER: SessionController = { viewerId: 'other', label: 'MacBook Pro', since: 10 };
const MINE: SessionController = { ...ME, since: 20 };
const PANE = { cols: 120, rows: 40 };

function setup(options: { remote?: boolean; viewer?: () => Promise<typeof ME> } = {}) {
  const calls: string[] = [];
  let settle: (result: { success: boolean }) => void = () => {};
  const transport = {
    sendInput: vi.fn((data: string) => void calls.push(data)),
    resize: vi.fn(),
    takeControl: vi.fn(
      () =>
        new Promise<never>((resolve) => {
          settle = resolve as never;
        })
    ),
    uploadImage: vi.fn(),
  };
  const onTakeControlFailed = vi.fn();
  const onInputDropped = vi.fn();
  const retry = vi.fn();
  const control = new SessionControl({
    transport: transport as never,
    isRemote: () => options.remote ?? true,
    viewer: options.viewer ?? (async () => ME),
    onTakeControlFailed,
    onInputDropped,
    retry,
  });
  const publish = async (
    controller: SessionController | null | undefined,
    size = { cols: 80, rows: 24 }
  ) => {
    control.update({ ...size, startedAt: 1, controller });
    await flush();
  };
  const settleTakeover = async (success: boolean) => {
    settle(success ? { success } : ({ success, error: { type: 'io' } } as never));
    await flush();
  };
  return {
    control,
    transport,
    calls,
    publish,
    settleTakeover,
    onTakeControlFailed,
    onInputDropped,
    retry,
  };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => vi.useRealTimers());

describe('SessionControl input', () => {
  it('takes control on the first key and then sends that key once', async () => {
    const t = setup();
    t.control.setVisible(true, PANE);
    await t.publish(OTHER);
    expect(t.control.role).toBe('viewer');

    t.control.sendInput('a');
    expect(t.calls).toEqual([]);
    expect(t.transport.takeControl).toHaveBeenCalledExactlyOnceWith({ ...PANE, viewer: ME });

    await t.settleTakeover(true);
    expect(t.calls).toEqual(['a']);
    await t.publish(MINE, PANE);
    expect(t.calls).toEqual(['a']);
  });

  it('keeps the order of keys typed while the takeover is in flight', async () => {
    const t = setup();
    await t.publish(OTHER);
    for (const key of ['a', 'b', 'c']) t.control.sendInput(key);
    await t.publish(MINE); // The host may publish before it answers.
    t.control.sendInput('d');
    expect(t.calls).toEqual([]);

    await t.settleTakeover(true);
    t.control.sendInput('e');
    expect(t.calls).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(t.transport.takeControl).toHaveBeenCalledOnce();
  });

  it('reports a failed takeover, sends nothing, and retries on the next key', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    await t.settleTakeover(false);
    expect(t.onTakeControlFailed).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.calls).toEqual([]);

    t.control.sendInput('b');
    await t.settleTakeover(true);
    expect(t.calls).toEqual(['b']);
  });

  it('reports a takeover that throws', async () => {
    const t = setup();
    t.transport.takeControl.mockImplementation(() => {
      throw new Error('disconnected');
    });
    await t.publish(OTHER);
    t.control.sendInput('a');
    await flush();
    expect(t.onTakeControlFailed).toHaveBeenCalledOnce();
    expect(t.control.takingControl).toBe(false);
  });

  it('gives up on a takeover that never answers, and ignores a late answer', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.onTakeControlFailed).toHaveBeenCalledOnce();
    await t.settleTakeover(true);
    expect(t.calls).toEqual([]);
  });

  it('takes control again when another computer takes it back', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    await t.settleTakeover(true);
    await t.publish(MINE);
    await t.publish({ ...OTHER, since: 30 });
    expect(t.control.role).toBe('viewer');
    t.control.sendInput('b');
    expect(t.transport.takeControl).toHaveBeenCalledTimes(2);
    expect(t.calls).toEqual(['a']);
  });

  it('sends synchronously as the controller', async () => {
    const t = setup();
    await t.publish(MINE);
    t.control.sendInput('a');
    expect(t.calls).toEqual(['a']);
  });

  it('drops automatic replies and pointer reports from a viewer without taking control', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('\x1b[?1;2c', 'reply');
    t.control.sendInput('\x1b[<0;1;1M', 'pointer');
    expect(t.calls).toEqual([]);
    expect(t.transport.takeControl).not.toHaveBeenCalled();
  });

  it('lets a viewer scroll without taking control', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('\x1b[<64;1;1M', 'scroll');
    expect(t.calls).toEqual(['\x1b[<64;1;1M']);
    expect(t.transport.takeControl).not.toHaveBeenCalled();
  });

  it('drops the controller replies to replayed output only', async () => {
    const t = setup();
    await t.publish(MINE);
    const end = t.control.beginReplay();
    t.control.sendInput('old', 'reply');
    end();
    t.control.sendInput('new', 'reply');
    expect(t.calls).toEqual(['new']);
  });

  it('holds replies until the first record says who answers', async () => {
    const mine = setup();
    mine.control.sendInput('reply', 'reply');
    expect(mine.calls).toEqual([]);
    await mine.publish(MINE);
    expect(mine.calls).toEqual(['reply']);

    const theirs = setup();
    theirs.control.sendInput('reply', 'reply');
    await theirs.publish(OTHER);
    expect(theirs.calls).toEqual([]);
  });
});

describe('SessionControl input typed before the first record', () => {
  it('takes control before sending it when another computer has control', async () => {
    const t = setup();
    for (const key of ['a', 'b']) t.control.sendInput(key);
    expect(t.calls).toEqual([]);

    await t.publish(OTHER);
    t.control.sendInput('c');
    expect(t.calls).toEqual([]);
    expect(t.transport.takeControl).toHaveBeenCalledOnce();

    await t.settleTakeover(true);
    t.control.sendInput('d');
    expect(t.calls).toEqual(['a', 'b', 'c', 'd']);
  });

  it('sends it in order once this computer turns out to be in control', async () => {
    const t = setup();
    for (const key of ['a', 'b']) t.control.sendInput(key);
    await t.publish(MINE);
    t.control.sendInput('c');
    expect(t.calls).toEqual(['a', 'b', 'c']);
    expect(t.transport.takeControl).not.toHaveBeenCalled();
  });

  it.each(['an older record', 'no records at all'])('sends it to a host with %s', async (kind) => {
    const t = setup();
    for (const key of ['a', 'b']) t.control.sendInput(key);
    if (kind === 'an older record') await t.publish(undefined);
    else t.control.markUnsupported();
    t.control.sendInput('c');
    expect(t.calls).toEqual(['a', 'b', 'c']);
  });

  it('keeps it while the session is still starting, but not for a session that ended', async () => {
    const t = setup();
    t.control.sendInput('a');
    t.control.update(undefined);
    expect(t.calls).toEqual([]);
    await t.publish(MINE);
    expect(t.calls).toEqual(['a']);

    t.control.update(undefined);
    t.control.sendInput('b');
    expect(t.calls).toEqual(['a']);
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('not-running');
  });

  it('never delays a local terminal', () => {
    const t = setup({ remote: false });
    t.control.sendInput('a');
    expect(t.calls).toEqual(['a']);
  });

  it('follows a session that turns out to be local', () => {
    const options = { remote: true };
    const t = setup(options);
    t.control.sendInput('a');
    options.remote = false;
    t.control.sendInput('b');
    expect(t.calls).toEqual(['a', 'b']);
  });
});

describe('SessionControl size', () => {
  it('never resizes or claims from a hidden pane', async () => {
    const t = setup();
    await t.publish(null);
    t.control.requestSize(120, 40);
    await t.publish(null, { cols: 90, rows: 30 });
    await t.publish(MINE);
    expect(t.transport.resize).not.toHaveBeenCalled();
    expect(t.transport.takeControl).not.toHaveBeenCalled();
    expect(t.control.visibleViewer).toBeUndefined();
  });

  it('claims an uncontrolled session from a visible pane, once', async () => {
    const t = setup();
    t.control.setVisible(true, PANE);
    await t.publish(null);
    await t.publish(null);
    expect(t.transport.resize).toHaveBeenCalledExactlyOnceWith(120, 40, ME);
  });

  it('does not resize as a viewer, even when the published size changes', async () => {
    const t = setup();
    t.control.setVisible(true, PANE);
    await t.publish(OTHER);
    t.control.requestSize(130, 50);
    await t.publish(OTHER, { cols: 200, rows: 60 });
    expect(t.transport.resize).not.toHaveBeenCalled();
    expect(t.control.followsPane).toBe(false);
    expect(t.control.publishedSize).toEqual({ cols: 200, rows: 60 });
  });

  it('applies a pane size that changed during a takeover', async () => {
    const t = setup();
    t.control.setVisible(true, PANE);
    await t.publish(OTHER);
    t.control.sendInput('a');
    t.control.requestSize(130, 50);
    expect(t.transport.resize).not.toHaveBeenCalled();
    await t.settleTakeover(true);
    expect(t.transport.resize).toHaveBeenCalledExactlyOnceWith(130, 50, ME);
  });

  it('resends a size the host missed once per spawn', async () => {
    const t = setup();
    t.control.setVisible(true, PANE);
    await t.publish(MINE);
    await t.publish(MINE);
    expect(t.transport.resize).toHaveBeenCalledOnce();
    t.control.update({ cols: 80, rows: 24, startedAt: 2, controller: MINE });
    expect(t.transport.resize).toHaveBeenCalledTimes(2);
  });
});

describe('SessionControl clipboard', () => {
  it('allows only the controller, and not for replayed output', async () => {
    const t = setup();
    expect(t.control.mayWriteClipboard).toBe(false);
    await t.publish(OTHER);
    expect(t.control.mayWriteClipboard).toBe(false);
    await t.publish(MINE);
    expect(t.control.mayWriteClipboard).toBe(true);
    t.control.beginReplay();
    expect(t.control.mayWriteClipboard).toBe(false);
    t.control.terminalDisposed(); // xterm will never finish that replay
    expect(t.control.mayWriteClipboard).toBe(true);
  });
});

describe('SessionControl without host support', () => {
  it.each([
    ['a local session', { remote: false }],
    ['an older server', { remote: true }],
  ])('behaves as before for %s', async (_name, options) => {
    const t = setup(options);
    await t.publish(undefined);
    expect(t.control.role).toBe('unsupported');
    t.control.sendInput('a');
    t.control.sendInput('reply', 'reply');
    t.control.sendInput('click', 'pointer');
    expect(t.calls).toEqual(['a', 'reply', 'click']);
    t.control.requestSize(120, 40); // hidden panes resized too
    expect(t.transport.resize).toHaveBeenCalledExactlyOnceWith(120, 40);
    expect(t.control.mayWriteClipboard).toBe(true);
    expect(t.control.followsPane).toBe(true);
    expect(t.transport.takeControl).not.toHaveBeenCalled();
  });

  it('applies a hidden size once an older server is recognised', async () => {
    const t = setup();
    t.control.requestSize(120, 40);
    expect(t.transport.resize).not.toHaveBeenCalled();
    t.control.markUnsupported();
    expect(t.transport.resize).toHaveBeenCalledExactlyOnceWith(120, 40);
  });

  it('sends nothing without an identity, and asks for it again on the next key', async () => {
    const viewer = vi.fn(async () => ME).mockRejectedValueOnce(new Error('no identity'));
    const t = setup({ viewer });
    await t.publish(OTHER);
    expect(t.control.role).toBe('unknown');
    await t.publish(OTHER);
    expect(viewer).toHaveBeenCalledOnce();
    t.control.sendInput('a');
    await flush();
    expect(t.calls).toEqual([]);
    expect(t.transport.takeControl).toHaveBeenCalledOnce();
  });
});

describe('SessionControl across a disconnect', () => {
  it.each([
    ['controller', MINE],
    ['viewer', OTHER],
  ])('holds keys from a former %s until the host says who controls it now', async (_r, before) => {
    const t = setup();
    await t.publish(before);
    t.control.disconnected();
    expect(t.control.role).toBe('unknown');
    t.control.sendInput('a');
    expect(t.calls).toEqual([]);

    await t.publish({ ...OTHER, since: 30 });
    expect(t.calls).toEqual([]);
    expect(t.transport.takeControl).toHaveBeenCalledOnce();
    await t.settleTakeover(true);
    expect(t.calls).toEqual(['a']);
  });

  it('abandons a takeover in flight, with its keys', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    t.control.disconnected();
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('disconnected');
    expect(t.control.takingControl).toBe(false);
    await t.publish({ ...OTHER, since: 30 });
    await t.settleTakeover(true);
    expect(t.calls).toEqual([]);
    expect(t.control.role).toBe('viewer');
  });

  it('forgets held keys and replies', async () => {
    const t = setup();
    t.control.sendInput('reply', 'reply');
    t.control.sendInput('a');
    t.control.disconnected();
    await t.publish(MINE);
    expect(t.calls).toEqual([]);
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('disconnected');
  });

  it('keeps showing the shared size meanwhile', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.disconnected();
    expect(t.control.followsPane).toBe(false);
    expect(t.control.publishedSize).toEqual({ cols: 80, rows: 24 });
  });

  it('says nothing and changes nothing for a local terminal', () => {
    const t = setup({ remote: false });
    t.control.disconnected();
    t.control.sendInput('a');
    expect(t.calls).toEqual(['a']);
    expect(t.onInputDropped).not.toHaveBeenCalled();
  });
});

describe('SessionControl limits on held keys', () => {
  it('drops them after a while, says so, and never sends the rest of what was typed', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.control.sendInput('rm -rf ./bu');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('unknown');
    t.control.sendInput('ild');
    expect(t.onInputDropped).toHaveBeenCalledTimes(2);
    await t.publish(MINE);
    expect(t.calls).toEqual([]);
    t.control.sendInput('ok');
    expect(t.calls).toEqual(['ok']);
  });

  it('drops everything when there is too much, rather than sending a part', async () => {
    const t = setup();
    t.control.sendInput('a');
    t.control.sendInput('x'.repeat(200_000));
    t.control.sendInput('b');
    expect(t.onInputDropped).toHaveBeenCalledWith('too-much');
    await t.publish(MINE);
    expect(t.calls).toEqual([]);
  });

  it('applies the same limit during a takeover', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    t.control.sendInput('x'.repeat(200_000));
    await t.settleTakeover(true);
    expect(t.calls).toEqual([]);
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('too-much');
  });

  it('never replays keys into a later process', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    t.control.update({ ...PANE, startedAt: 1, controller: OTHER, status: 'exited' });
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('not-running');
    t.control.update({ ...PANE, startedAt: 2, controller: MINE, status: 'running' });
    await t.settleTakeover(true);
    expect(t.calls).toEqual([]);
  });

  it('holds keys for a session that is starting', async () => {
    const t = setup();
    t.control.update({ ...PANE, startedAt: 1, controller: MINE, status: 'starting' });
    t.control.sendInput('a');
    await flush();
    expect(t.calls).toEqual([]);
    await t.publish(MINE);
    expect(t.calls).toEqual(['a']);
  });

  it('sends nothing when another computer takes over right after', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('a');
    await t.publish({ viewerId: 'third', label: 'Laptop', since: 40 });
    await t.settleTakeover(true);
    expect(t.calls).toEqual([]);
    expect(t.onTakeControlFailed).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe('SessionControl.takeControl for programmatic input', () => {
  it('waits until it is known who is in control', async () => {
    const t = setup();
    const done = vi.fn();
    void t.control.takeControl().then(done);
    await flush();
    expect(done).not.toHaveBeenCalled();
    await t.publish(MINE);
    expect(done).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('refuses when that stays unknown', async () => {
    vi.useFakeTimers();
    const t = setup();
    const done = vi.fn();
    void t.control.takeControl().then(done);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe('SessionControl during a start this app asked for', () => {
  const record = (startedAt: number, status: 'running' | 'exited' = 'running') => ({
    ...PANE,
    startedAt,
    status,
    controller: MINE,
  });
  const request = () => {
    let done: () => void = () => {};
    let fail: (error: Error) => void = () => {};
    const promise = new Promise<void>((resolve, reject) => {
      done = resolve;
      fail = reject;
    });
    return { promise, done: () => done(), fail: () => fail(new Error('no')) };
  };

  it('holds what is typed after a restart for the new process, and nothing from before', async () => {
    const t = setup();
    await t.publish(MINE);
    t.control.update(record(1, 'exited'));
    t.control.sendInput('before');
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('not-running');

    const start = request();
    t.control.expectStart(start.promise);
    t.control.sendInput('a');
    t.control.update(record(1, 'exited')); // the list has not caught up
    t.control.update(undefined); // the old record was removed
    start.done();
    await flush();
    t.control.sendInput('b');
    expect(t.calls).toEqual([]);

    t.control.update(record(2));
    await flush();
    expect(t.calls).toEqual(['a', 'b']);
    expect(t.onInputDropped).toHaveBeenCalledOnce();
  });

  it('drops what was held for the old process when its end arrives after the request', async () => {
    const t = setup();
    await t.publish(OTHER);
    t.control.sendInput('before');
    t.control.expectStart(request().promise);
    t.control.update(record(1, 'exited'));
    expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('not-running');
    t.control.sendInput('after');
    t.control.update(record(2));
    await t.settleTakeover(true);
    expect(t.calls).toEqual(['after']);
  });

  it('drops it when the start fails, or the new process ends at once', async () => {
    for (const outcome of ['fails', 'ends']) {
      const t = setup();
      await t.publish(MINE);
      t.control.update(record(1, 'exited'));
      const start = request();
      t.control.expectStart(start.promise);
      t.control.sendInput('a');
      if (outcome === 'fails') start.fail();
      else t.control.update(record(2, 'exited'));
      await flush();
      expect(t.onInputDropped).toHaveBeenCalledExactlyOnceWith('not-running');
      t.control.sendInput('b');
      expect(t.onInputDropped).toHaveBeenCalledTimes(2);
      t.control.update(record(3));
      expect(t.calls).toEqual([]);
    }
  });

  it('keeps the limit, and stops expecting a process that never shows up', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.publish(MINE);
    t.control.update(record(1, 'exited'));
    t.control.expectStart(Promise.resolve());
    t.control.sendInput('a');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.onInputDropped).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    t.control.sendInput('b');
    expect(t.onInputDropped).toHaveBeenLastCalledWith('not-running');
    expect(t.calls).toEqual([]);
  });

  it('lets programmatic input wait for the new process', async () => {
    const t = setup();
    await t.publish(MINE);
    t.control.update(record(1, 'exited'));
    t.control.expectStart(Promise.resolve());
    const taken = t.control.takeControl();
    t.control.update(record(2));
    await expect(taken).resolves.toBe(true);
  });
});

describe('SessionControl.cannotTell', () => {
  it('shows once typing had to be dropped, until a record arrives', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.control.sendInput('a');
    expect(t.control.cannotTell).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.control.cannotTell).toBe(true);
    t.control.retryControl();
    expect(t.retry).toHaveBeenCalledOnce();
    t.control.sendInput('b');
    expect(t.calls).toEqual([]);
    await t.publish(MINE);
    expect(t.control.cannotTell).toBe(false);
  });

  it('asks for the viewer identity again on a retry', async () => {
    const viewer = vi.fn(async () => ME).mockRejectedValueOnce(new Error('no identity'));
    const t = setup({ viewer });
    await t.publish(MINE);
    t.control.setStalled(true);
    expect(t.control.cannotTell).toBe(true);
    t.control.retryControl();
    await flush();
    expect(t.control.role).toBe('controller');
    expect(t.control.cannotTell).toBe(false);
  });

  it('is not shown for a local, unsupported or ended session', async () => {
    const local = setup({ remote: false });
    local.control.setStalled(true);
    expect(local.control.cannotTell).toBe(false);
    const t = setup();
    await t.publish(MINE);
    t.control.update(undefined);
    t.control.setStalled(true);
    expect(t.control.cannotTell).toBe(false);
  });
});
