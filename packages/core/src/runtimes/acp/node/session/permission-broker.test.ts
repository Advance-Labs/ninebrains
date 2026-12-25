import { describe, expect, it, vi } from 'vitest';
import type { AcpPermissionRequest } from '#runtimes/acp/api';
import { PermissionBroker } from './permission-broker';

describe('PermissionBroker', () => {
  it('never expires a pending request: the in-app band answers it whenever', async () => {
    vi.useFakeTimers();
    try {
      const broker = new PermissionBroker();
      const answered = broker.request({ requestId: 'r1' } as AcpPermissionRequest);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(broker.settle('r1', 'allow')).toBe(true);
      await expect(answered).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
