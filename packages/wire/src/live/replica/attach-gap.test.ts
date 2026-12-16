import { createManualClock, deferred, waitFor } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { LiveSource } from '../../api/channel';
import type { LiveClientHandle, LiveJobClientHandle } from '../../api/client';
import { defineContract, liveJob, liveLog } from '../../api/define';
import { createTestWire } from '../../testing';
import { LiveLogSource } from '../log';
import { LiveStateSource } from '../state';
import { ReplicaJob, type ReplicaJobState } from './job';
import { ReplicaLog } from './log';
import { ReplicaState } from './state';

/** A remote source that changes once after the first snapshot and before the subscription. */
function changesBeforeSubscribe(source: LiveSource, change: () => void): LiveClientHandle<never> {
  return {
    topic: 'topic',
    snapshot: async () => (await source.snapshot()) as never,
    attach: async (push: Parameters<LiveSource['subscribe']>[0]) => {
      await Promise.resolve();
      change();
      return source.subscribe(push);
    },
    asLiveSource: () => source,
  };
}

const build = liveJob({
  input: z.object({}),
  progress: z.object({}),
  result: z.object({ artifact: z.string() }),
  error: z.object({}),
});
type BuildState = ReplicaJobState<typeof build>;
const RUNNING: BuildState = { status: 'running', progress: [], progressCount: 0 } as never;
const SUCCEEDED: BuildState = { status: 'succeeded', result: { artifact: 'a.zip' } } as never;

const jobSource = () => new LiveStateSource<BuildState>(RUNNING);

function jobHandle(handle: LiveClientHandle<never>) {
  return {
    def: build,
    handle: () => handle,
    cancel: async () => {},
  } as unknown as LiveJobClientHandle<typeof build>;
}

describe('a change between the first snapshot and the subscription', () => {
  it('reaches a log replica, once, without waiting for more output', async () => {
    const source = new LiveLogSource();
    source.append('before\n');
    let text = '';
    const replica = new ReplicaLog(
      changesBeforeSubscribe(source, () => source.append('ready\n')),
      {
        store: {
          reset: (data) => {
            text = data.text;
          },
          append: (chunk) => {
            text += chunk;
          },
        },
      }
    );

    await waitFor(() => text.includes('ready'));
    source.append('after\n');
    await waitFor(() => text.includes('after'));

    expect(text).toBe('before\nready\nafter\n');
    await replica.dispose();
  });

  it('reaches a state replica', async () => {
    const source = new LiveStateSource({ value: 1 });
    const replica = new ReplicaState<{ value: number }>(
      changesBeforeSubscribe(source, () => source.replace({ value: 2 })),
      { schema: z.object({ value: z.number() }) }
    );

    await replica.ready;
    await waitFor(() => replica.current().value === 2);
    await replica.dispose();
  });

  it('reaches a job replica as the result', async () => {
    const source = jobSource();
    const replica = new ReplicaJob(
      jobHandle(changesBeforeSubscribe(source, () => source.replace(SUCCEEDED))),
      'job'
    );

    await replica.ready;
    await expect(within(replica.result)).resolves.toEqual({ artifact: 'a.zip' });
    expect(replica.getState()).toMatchObject({ status: 'succeeded' });
    await replica.dispose();
  });

  it('keeps a job ready when it ends before the first snapshot arrives', async () => {
    const source = jobSource();
    const first = deferred<void>();
    let snapshots = 0;
    const replica = new ReplicaJob(
      jobHandle({
        topic: 'topic',
        snapshot: async () => {
          snapshots += 1;
          if (snapshots === 1) await first.promise;
          return source.snapshot() as never;
        },
        attach: async (push) => source.subscribe(push),
        asLiveSource: () => source,
      }),
      'job'
    );

    await waitFor(() => snapshots === 1);
    source.replace(SUCCEEDED);
    await expect(within(replica.result)).resolves.toEqual({ artifact: 'a.zip' });
    first.resolve();
    await expect(within(replica.ready)).resolves.toBeUndefined();
    await replica.dispose();
  });
});

describe('a peer that is connected but does not answer', () => {
  const api = defineContract({ output: liveLog({ key: z.object({}) }) });

  /** A source whose subscription only completes when the test says so. */
  function slowSubscribe(source: LiveSource) {
    const gate = deferred<void>();
    const unsubscribed = vi.fn();
    const asked = vi.fn();
    const slow: LiveSource = {
      snapshot: () => source.snapshot(),
      subscribe: async (push) => {
        asked();
        await gate.promise;
        const unsubscribe = await source.subscribe(push);
        return () => {
          unsubscribed();
          unsubscribe();
        };
      },
    };
    return { slow, gate, asked, unsubscribed };
  }

  it('fails after 30 seconds and leaves no late subscription behind', async () => {
    const clock = createManualClock();
    const source = new LiveLogSource();
    const { slow, gate, asked, unsubscribed } = slowSubscribe(source);
    const client = createTestWire(api, { output: () => slow }).client;
    const append = vi.fn();
    const reset = vi.fn();
    const replica = new ReplicaLog(client.output.handle({}), { clock, store: { reset, append } });
    const failed = replica.ready.catch((error: unknown) => error);
    await waitFor(() => asked.mock.calls.length === 1);

    await clock.advanceBy(29_999);
    expect(await Promise.race([failed, Promise.resolve('waiting')])).toBe('waiting');
    await clock.advanceBy(1);
    expect(await within(failed)).toMatchObject({ code: 'TIMEOUT' });

    // The answer comes after all.
    gate.resolve();
    await waitFor(() => unsubscribed.mock.calls.length === 1);
    source.append('late');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(append).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it.each(['state', 'job'] as const)('fails a %s replica too', async (kind) => {
    const clock = createManualClock();
    const never = {
      topic: 'topic',
      snapshot: () => Promise.reject(new Error('asked before subscribing')),
      attach: (_push: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
        }),
      asLiveSource: () => new LiveLogSource(),
    };
    const replica =
      kind === 'state'
        ? new ReplicaState(never, { clock })
        : new ReplicaJob(jobHandle(never), 'job', { clock });
    const failed = replica.ready.catch((error: unknown) => error);

    await clock.advanceBy(30_000);

    expect(await within(failed)).toMatchObject({ code: 'TIMEOUT' });
    await within(replica.dispose());
  });

  it('can be disposed while it is still waiting', async () => {
    const { slow, asked } = slowSubscribe(new LiveLogSource());
    const client = createTestWire(api, { output: () => slow }).client;
    const replica = new ReplicaLog(client.output.handle({}));
    await waitFor(() => asked.mock.calls.length === 1);

    await within(replica.dispose());
    await expect(within(replica.ready)).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

/** Fails a promise that would otherwise hang the test. */
function within<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('still waiting after 1 s')), 1_000);
    }),
  ]);
}
