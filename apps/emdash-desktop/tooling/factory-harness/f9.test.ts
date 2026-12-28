/** F9: a phone answers an ACP permission. The real ACP runtime asks, the real bridge applies. */
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import { peek } from '@emdash/wire/state';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EscalationBridge,
  ESCALATION_BRIDGE_TICK_MS,
} from '@core/features/escalations/node/escalation-bridge';
import { createVerdictRecords } from '@core/features/escalations/node/verdict-records';
import { createEscalationPublisher } from '@main/bootstrap/boot/ninebrains/escalation-publisher';
import {
  makeAcpHarness,
  makeStartInput,
} from '../../../../packages/core/src/runtimes/acp/node/acp-test-support';
import { AcpRuntime } from '../../../../packages/core/src/runtimes/acp/node/runtime/runtime';
import { outcome } from '../../../mobile/src/needs-you/text';
import { HOST, MINUTE, SECOND, startHostWorld, type HostWorld, type Phone } from './host-world';

const conversationId = 'conv-1';
let world: HostWorld;
let mac: Awaited<ReturnType<HostWorld['desktop']>>;
let phone: Phone;
let acp: Awaited<ReturnType<typeof chat>>;

/** One local chat session, and the bridge that offers what it asks. */
async function chat() {
  const { db, close } = await openFixture('empty');
  world.cleanups.push(close);
  const harness = makeAcpHarness();
  const runtime = new AcpRuntime(harness.deps);
  world.cleanups.push(() => runtime.dispose());
  const launch = async () => {
    const started = await runtime.launchSession(makeStartInput({ conversationId }));
    if (!started.success) throw new Error('the chat did not start');
  };
  await launch();
  const pending = () => {
    const state = runtime.sessionLiveModels(conversationId)?.states.state;
    return (state && peek(state)?.pendingPermissions) ?? [];
  };
  const resolved = vi.fn();
  const bridge = new EscalationBridge({
    publisher: createEscalationPublisher(mac.client),
    rpId: mac.client.host,
    pinnedPhone: (id) => mac.pinned.get(id),
    records: createVerdictRecords(db),
    permissions: async () =>
      pending().map(({ requestId, options, bound }) => ({
        conversationId,
        taskId: 't1',
        projectId: 'p1',
        taskName: 'Fix the lid',
        requestId,
        options,
        bound,
      })),
    questions: async () => [],
    resolvePermission: async (...answer) => {
      resolved(...answer);
      return runtime.resolvePermission(...answer).success;
    },
    clock: world.clock,
    onError: () => {},
  });
  world.cleanups.push(bridge.start());
  mac.client.onConnected(() => bridge.republish());
  return {
    pending,
    resolved,
    answerInApp: (optionId: string) =>
      runtime.resolvePermission(conversationId, pending()[0]!.requestId, optionId),
    /** The agent asks, and waits for the answer. */
    ask: (command = 'ls', toolCallId = 'tool-1') =>
      harness.client().requestPermission({
        sessionId: 'session-1',
        toolCall: { toolCallId, title: 'Run a command', kind: 'execute', rawInput: { command } },
        options: [
          { optionId: 'opt-always', name: 'Always', kind: 'allow_always' },
          { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
        ],
      }),
    async restart() {
      await runtime.stopSession(conversationId);
      await launch();
    },
  };
}

beforeEach(async () => {
  world = await startHostWorld();
  mac = await world.desktop();
  phone = await world.pairPhone(mac);
  acp = await chat();
});
afterEach(() => world.stop());

const tick = () => world.advance(ESCALATION_BRIDGE_TICK_MS, ESCALATION_BRIDGE_TICK_MS);
async function offered() {
  await vi.waitFor(async () => {
    await tick();
    expect(world.open()).toHaveLength(1);
  });
  return world.open()[0]!;
}
const settled = (id: string, state: string) =>
  vi.waitFor(async () => {
    await tick();
    expect(world.get(id).state).toBe(state);
  });

it.each([
  ['allow-once', 'opt-allow'],
  ['deny', 'opt-deny'],
])('%s from the phone resolves that one request, once', async (choiceId, optionId) => {
  const first = acp.ask();
  void acp.ask('rm -rf /', 'tool-2');
  await vi.waitFor(async () => {
    await tick();
    expect(world.open()).toHaveLength(2);
  });
  const { id } = world.open().find(({ bound }) => JSON.stringify(bound).includes('ls'))!;
  const session = await phone.unlocked();
  const signed = await phone.sign(session, id, choiceId);
  expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });

  expect(await first).toEqual({ outcome: { outcome: 'selected', optionId } });
  await settled(id, 'applied');
  expect(acp.resolved).toHaveBeenCalledOnce();
  expect(acp.pending()).toHaveLength(1);
  // The same signed answer again, and the answer of a later tap.
  expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: false });
  await tick();
  expect(acp.resolved).toHaveBeenCalledOnce();
});

it('refuses an answer to an input that changed, and to a session that restarted', async () => {
  void acp.ask();
  const { id } = await offered();
  const session = await phone.unlocked();
  const old = await phone.sign(session, id, 'allow-once');
  await acp.answerInApp('opt-deny');
  void acp.ask('rm -rf /');
  await vi.waitFor(async () => {
    await tick();
    expect(JSON.stringify(world.open())).toContain('rm -rf');
  });
  expect(await session.wire.escalations.answer(old)).toMatchObject({ success: false });

  const [changed] = world.open();
  const beforeRestart = await phone.sign(session, changed!.id, 'allow-once');
  await acp.restart();
  void acp.ask('rm -rf /'); // the very same call, asked by another session
  await vi.waitFor(async () => {
    await tick();
    expect(world.open()[0]?.bindingHash).not.toBe(changed!.bindingHash);
    expect(world.open()).toHaveLength(1);
  });
  expect(await session.wire.escalations.answer(beforeRestart)).toMatchObject({ success: false });
  await tick();
  expect(acp.resolved).not.toHaveBeenCalled();
  expect(acp.pending()).toHaveLength(1);
});

describe('a bad signature', () => {
  const stranger = createVirtualAuthenticator(HOST);
  const cases: [string, Parameters<Phone['sign']>[3]][] = [
    ['another key', { passkey: stranger }],
    ['another origin', { options: { origin: 'https://evil.example' } }],
    ['another RP ID', { options: { rpId: 'evil.example' } }],
    ['no user verification', { options: { uv: false } }],
    ['another revision than was signed', { edit: { revision: 7 } }],
  ];

  it.each(cases)('is refused by the host: %s', async (_, how) => {
    void acp.ask();
    const { id } = await offered();
    const session = await phone.unlocked();
    const signed = await phone.sign(session, id, 'allow-once', how);
    expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: false });
    await tick();
    expect(world.get(id).state).toBe('open');
    expect(acp.resolved).not.toHaveBeenCalled();
  });

  it.each(cases.slice(0, 4))('is refused by the desktop when the host lies: %s', async (_, how) => {
    vi.spyOn(world.runtime.verifier, 'assertion').mockResolvedValue(true);
    void acp.ask();
    const { id } = await offered();
    const session = await phone.unlocked();
    const signed = await phone.sign(session, id, 'allow-once', how);
    expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });
    await settled(id, 'stale');
    expect(acp.resolved).not.toHaveBeenCalled();
    expect(acp.pending()).toHaveLength(1); // the app still asks
  });

  it('is refused by the desktop for a phone that was unpinned here', async () => {
    void acp.ask();
    const { id } = await offered();
    await mac.pinned.unpin(phone.deviceId);
    const session = await phone.unlocked();
    const signed = await phone.sign(session, id, 'allow-once');
    expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });
    await settled(id, 'stale');
    expect(acp.resolved).not.toHaveBeenCalled();
  });
});

it('expiry ends the phone offer, and the app can still answer', async () => {
  const asked = acp.ask();
  const { id } = await offered();
  await world.advance(10 * MINUTE);
  await settled(id, 'expired');
  expect(world.open()).toEqual([]);
  expect(acp.answerInApp('opt-allow').success).toBe(true);
  expect(await asked).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow' } });
});

it('waits for a desktop that is away, and applies the answer when it returns', async () => {
  const asked = acp.ask();
  const { id } = await offered();
  const session = await phone.unlocked();
  mac.offline();
  const signed = await phone.sign(session, id, 'allow-once');
  await session.wire.escalations.answer(signed);
  await world.advance(MINUTE);
  expect(outcome(world.get(id), phone.deviceId, 0)).toBe('Recorded, waiting for the desktop');
  expect(acp.resolved).not.toHaveBeenCalled();
  mac.online();
  await world.advance(30 * SECOND, SECOND);
  await settled(id, 'applied');
  expect(await asked).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow' } });
});

it('drops an answer whose deadline passed while the desktop was away', async () => {
  void acp.ask();
  const { id } = await offered();
  const session = await phone.unlocked();
  mac.offline();
  await session.wire.escalations.answer(await phone.sign(session, id, 'allow-once'));
  await world.advance(11 * MINUTE);
  mac.online();
  await world.advance(MINUTE, SECOND);
  await settled(id, 'expired');
  expect(acp.resolved).not.toHaveBeenCalled();
  expect(acp.pending()).toHaveLength(1);
});
