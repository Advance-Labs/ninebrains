import { ManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { createFakePushSender } from './fakes/ports';
import { createInMemoryDelivery } from './fakes/services';
import { isCompatibleApiVersion } from './handshake';
import { createInMemoryFactoryRuntime } from './in-memory';
import type { PushSender } from './ports';

const sub = { endpoint: 'https://web.push.apple.com/x', p256dh: 'p', auth: 'a' };
const payload = { v: 1, kind: 'test', count: 0, ref: 'r' } as const;

describe('Pause', () => {
  it('lets no push out until Resume', async () => {
    const sender = createFakePushSender();
    let delivered!: PushSender;
    const runtime = createInMemoryFactoryRuntime({
      clock: new ManualClock(0),
      parts: {
        push: () => sender,
        delivery: (deps) => {
          delivered = deps.push;
          return createInMemoryDelivery();
        },
      },
    });
    runtime.heartbeat.pause('d1', 'away');
    const held = await delivered.send(sub, payload, { urgency: 'normal', ttlSec: 60 });
    expect(held).toEqual({ success: false, error: 'network' });
    expect(sender.sent).toEqual([]);
    runtime.heartbeat.resume('d1');
    await delivered.send(sub, payload, { urgency: 'normal', ttlSec: 60 });
    expect(sender.sent).toHaveLength(1);
    await runtime.dispose();
  });
});

describe('apiVersion', () => {
  it('refuses a different major only', () => {
    expect(isCompatibleApiVersion('1.0')).toBe(true);
    expect(isCompatibleApiVersion('1.7')).toBe(true);
    expect(isCompatibleApiVersion('2.0')).toBe(false);
    expect(isCompatibleApiVersion('')).toBe(false);
  });
});
