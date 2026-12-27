import { describe, expect, it, vi } from 'vitest';
import type { AcpPermissionRequest } from '#runtimes/acp/api';
import { PermissionBroker } from './permission-broker';

describe('PermissionBroker', () => {
  it('never expires a pending request: the in-app band answers it whenever', async () => {
    vi.useFakeTimers();
    try {
      const broker = new PermissionBroker('claude');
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

  it('binds the exact tool input to one session', () => {
    const toolCall = { toolCallId: 't1', title: 'Bash', rawInput: { b: 1, a: ['x'] } };
    const broker = new PermissionBroker('claude');
    const bound = broker.bind(toolCall);
    expect(bound).toEqual({
      type: 'tool',
      provider: 'claude',
      toolName: 'Bash',
      toolCallId: 't1',
      inputJson: '{"a":["x"],"b":1}',
      sessionEpoch: expect.stringMatching(/.{22,}/),
    });
    expect(broker.bind({ ...toolCall, rawInput: { a: ['x'], b: 1 } })).toEqual(bound);
    expect(broker.bind({ ...toolCall, rawInput: { a: ['y'], b: 1 } })).not.toEqual(bound);
    expect(new PermissionBroker('claude').bind(toolCall)?.sessionEpoch).not.toBe(
      bound?.sessionEpoch
    );
  });

  it('binds nothing when the exact input cannot be shown', () => {
    const broker = new PermissionBroker('claude');
    expect(broker.bind(undefined)).toBeUndefined();
    for (const rawInput of [undefined, null, { n: Number.NaN }, { text: 'x'.repeat(16_384) }]) {
      expect(broker.bind({ toolCallId: 't1', title: 'Bash', rawInput })).toBeUndefined();
    }
  });
});
