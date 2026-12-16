import type { Unsubscribe } from '@emdash/shared';
import { runWithTimeout, TimeoutError, type Clock } from '@emdash/shared/scheduling';
import type { LiveSnapshot, LiveUpdate } from '../../api/channel';
import type { LiveClientHandle } from '../../api/client';
import { DEFAULT_CALL_TIMEOUT_MS } from '../../api/connect';
import { WireError } from '../../api/protocol';

export type ReplicaUpstream<T> = {
  /** The first snapshot. Rejects when the peer does not answer in time or on `detach`. */
  snapshot: Promise<LiveSnapshot<T>>;
  /** Ends the subscription, including one that is still being set up. */
  detach(): Promise<void>;
};

/**
 * Subscribes, then takes the first snapshot. The other order loses a change that happens between
 * the two, and nothing notices until the next change. A live attach has no deadline of its own, so
 * one deadline covers both steps.
 */
export function startReplica<T>(
  handle: Pick<LiveClientHandle<T>, 'attach' | 'snapshot' | 'topic'>,
  push: (update: LiveUpdate) => void,
  options: { onReattach: () => void; clock?: Clock }
): ReplicaUpstream<T> {
  const abort = new AbortController();
  const attached: Promise<Unsubscribe> = handle.attach(push, {
    onReattach: options.onReattach,
    signal: abort.signal,
  });
  const snapshot = runWithTimeout(() => attached.then(() => handle.snapshot()), {
    timeoutMs: DEFAULT_CALL_TIMEOUT_MS,
    signal: abort.signal,
    clock: options.clock,
  }).catch((error: unknown) => {
    if (!(error instanceof TimeoutError)) throw error;
    throw new WireError(
      'TIMEOUT',
      `Wire replica of '${handle.topic}' did not start within ${error.durationMs}ms`
    );
  });
  return {
    snapshot,
    detach() {
      abort.abort(new WireError('CANCELLED', 'Wire replica disposed'));
      return attached.then(
        (unsubscribe) => unsubscribe(),
        () => {}
      );
    },
  };
}
