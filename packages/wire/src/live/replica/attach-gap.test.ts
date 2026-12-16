import { waitFor } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveSource } from '../../api/channel';
import { LiveLogSource } from '../log';
import { LiveStateSource } from '../state';
import { ReplicaLog } from './log';
import { ReplicaState } from './state';

/** A remote source that changes once after the first snapshot and before the subscription. */
function changesBeforeSubscribe(source: LiveSource, change: () => void) {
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
});
