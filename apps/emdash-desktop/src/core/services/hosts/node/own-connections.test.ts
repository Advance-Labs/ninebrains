import { memoryTransportPair } from '@emdash/wire/rpc';
import { describe, expect, it } from 'vitest';
import { otherConnections, OwnConnections } from './own-connections';

describe('OwnConnections', () => {
  it('counts a socket until we close it or it drops', () => {
    const own = new OwnConnections();
    const closed = own.track(memoryTransportPair().left);
    const dropped = memoryTransportPair();
    own.track(dropped.left);
    expect(own.count).toBe(2);

    closed.close?.();
    closed.close?.();
    expect(own.count).toBe(1);
    dropped.disconnect();
    expect(own.count).toBe(0);
  });
});

describe('otherConnections', () => {
  it.each([
    { total: 1, before: 1, after: 1, others: 0 },
    { total: 2, before: 1, after: 1, others: 1 },
    { total: 3, before: 2, after: 1, others: 2 },
    { total: 0, before: 1, after: 1, others: 0 },
  ])('$total open, $before then $after ours: $others', ({ total, before, after, others }) => {
    expect(otherConnections(total, before, after)).toBe(others);
  });
});
