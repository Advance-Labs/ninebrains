import type { FactoryError } from '@emdash/core/runtimes/factory/api';
import type { Result } from '@emdash/shared';
import { useEffect, useState } from 'react';

/**
 * A plain call, asked again with every heartbeat: the digest and the monitor's status are not live
 * models. The last answer stays on the screen while the next one is on its way, or fails.
 */
export function useAsked<T>(
  ask: (hostNow: number) => Promise<Result<T, { type: FactoryError }>>,
  hostNow: number | undefined
): { data: T | undefined; failed: boolean } {
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (hostNow === undefined) return;
    let stopped = false;
    const settle = (next: Result<T, unknown> | null) => {
      if (stopped) return;
      setFailed(!next?.success);
      if (next?.success) setData(next.data);
    };
    ask(hostNow).then(settle, () => settle(null));
    return () => {
      stopped = true;
    };
    // `ask` is written in place, so it is new on every render; the heartbeat is what asks again.
  }, [hostNow]); // oxlint-disable-line react-hooks/exhaustive-deps
  return { data, failed };
}
