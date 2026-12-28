import { ManualClock } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { createInMemoryFactoryRuntime, inMemoryFactoryParts } from './in-memory';

describe('factory composition', () => {
  it('hands the host config to every owner and disposes the long-running ones', async () => {
    const config = { stateDir: '/state', deadManUrl: 'https://dead.test' };
    const dispose = vi.fn();
    const seen: unknown[] = [];
    const runtime = createInMemoryFactoryRuntime({
      clock: new ManualClock(0),
      config,
      parts: {
        audit: (deps) => {
          seen.push(deps.config);
          return inMemoryFactoryParts.audit(deps);
        },
        monitor: (deps) => {
          seen.push(deps.config);
          return { ...inMemoryFactoryParts.monitor(deps), dispose };
        },
      },
    });
    expect(seen).toEqual([config, config]);
    await runtime.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
