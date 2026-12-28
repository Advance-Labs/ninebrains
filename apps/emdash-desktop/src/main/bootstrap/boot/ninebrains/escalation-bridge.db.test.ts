/** E-03 end to end: the bridge, the real client and publisher, and a host over in-memory sockets. */
import {
  bindingHash,
  createInMemoryFactoryRuntime,
  toBase64Url,
  verdictChallenge,
  type EscalationPublisher,
  type Verdict,
  type VerdictBinding,
} from '@emdash/core/runtimes/factory/api';
import { createVerifier } from '@emdash/core/runtimes/factory/node';
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import { ok } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import type { WebSocketLike } from '@emdash/wire/rpc';
import { openFixture } from '@tooling/utils/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EscalationBridge,
  ESCALATION_BRIDGE_TICK_MS,
  type EscalationBridgeDeps,
  type EscalationSession,
  type PendingPermission,
} from '@core/features/escalations/node/escalation-bridge';
import { createVerdictRecords } from '@core/features/escalations/node/verdict-records';
import { createFactoryClient } from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryIdentity,
  createPinnedPhones,
} from '@core/features/machines/node/factory-identity/identity';
import { kv } from '@core/services/app-db/node/schema';
import { createEscalationPublisher } from './escalation-publisher';
import { acceptSocket, memorySink, socketPair } from './factory-host-fixture';

const HOST = 'nb.example.ts.net';
const TEN_MINUTES = 10 * 60_000;
type Phone = ReturnType<typeof createVirtualAuthenticator>;
type SignOptions = Parameters<Phone['sign']>[1];

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const session: EscalationSession = {
  conversationId: 'c1',
  taskId: 't1',
  projectId: 'p1',
  taskName: 'Fix the build',
};

function permission(command = 'ls', requestId = 'r1'): PendingPermission {
  return {
    ...session,
    requestId,
    options: [
      { optionId: 'opt-always', name: 'Always', kind: 'allow_always' },
      { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
    ],
    bound: {
      type: 'tool',
      provider: 'claude',
      toolName: 'Bash',
      toolCallId: 'tool-1',
      inputJson: JSON.stringify({ command }),
      sessionEpoch: 'epoch-1',
    },
  };
}

/** The local side: what the in-app band shows, and what a verdict does to it. */
async function desktop() {
  const clock = new ManualClock(1_000_000);
  const { db, close } = await openFixture('empty');
  cleanups.push(close);
  const pinned = createPinnedPhones(memorySink().sink);
  const local = {
    pending: [permission()] as PendingPermission[],
    questions: [] as EscalationSession[],
  };
  const resolvePermission = vi.fn<EscalationBridgeDeps['resolvePermission']>(
    async (_conversation, requestId) => {
      const known = local.pending.some((p) => p.requestId === requestId);
      local.pending = local.pending.filter((p) => p.requestId !== requestId);
      return known;
    }
  );
  const onError = vi.fn();
  const records = createVerdictRecords(db);
  const start = (publisher: EscalationPublisher, overrides: Partial<EscalationBridgeDeps> = {}) => {
    const bridge = new EscalationBridge({
      publisher,
      rpId: HOST,
      pinnedPhone: (id) => pinned.get(id),
      records,
      permissions: async () => local.pending,
      questions: async () => local.questions,
      resolvePermission,
      clock,
      onError,
      ...overrides,
    });
    const stop = bridge.start();
    cleanups.push(stop);
    return { bridge, stop };
  };
  const pin = async (phone: Phone, deviceId: string) => {
    await pinned.pin({
      deviceId,
      label: 'iPhone',
      pinnedAt: 0,
      credential: {
        type: 'webauthn',
        credentialId: toBase64Url(phone.credentialId),
        publicKeyCose: toBase64Url(new Uint8Array(phone.publicKeyCose)),
        signCount: 0,
        backupEligible: false,
        backupState: false,
        rpId: HOST,
      },
    });
  };
  const tick = () => clock.advanceBy(ESCALATION_BRIDGE_TICK_MS);
  return { clock, db, local, records, resolvePermission, onError, start, pin, tick };
}

async function withHost({ dropFirst = false } = {}) {
  const d = await desktop();
  const runtime = createInMemoryFactoryRuntime({
    clock: d.clock,
    config: { stateDir: '', rpId: HOST },
    parts: { verifier: createVerifier },
  });
  const identity = createFactoryIdentity(memorySink().sink);
  const desktopId = await identity.publicKey();
  runtime.devices.authorizeDesktop(desktopId, 'Mac');
  const sockets: WebSocketLike[] = [];
  let reachable = true;
  const client = createFactoryClient({
    gatewayUrl: `https://${HOST}`,
    identity,
    confirmPresence: async () => true,
    clock: d.clock,
    openSocket: () => {
      if (!reachable) throw new Error('offline');
      const [near, far] = socketPair();
      sockets.push(near);
      acceptSocket(runtime, far);
      return near;
    },
  });
  cleanups.push(
    () => runtime.dispose(),
    () => client.dispose()
  );
  if (dropFirst) client.onConnected(() => sockets.length === 1 && sockets[0]!.close());
  const publisher = createEscalationPublisher(client);
  const publish = vi.spyOn(publisher, 'publish');
  const { bridge } = d.start(publisher);
  client.onConnected(() => bridge.republish());

  const phone = createVirtualAuthenticator(HOST);
  await d.pin(phone, 'phone-1');
  const only = () => {
    const list = runtime.escalations.list();
    expect(list).toHaveLength(1);
    return list[0]!;
  };
  const offered = () => vi.waitFor(() => expect(only().state).toBe('open'));
  /** The host takes any proof: it stands for one that lies. */
  const answer = async (
    choiceId: string,
    {
      by = phone,
      deviceId = 'phone-1',
      ...options
    }: SignOptions & { by?: Phone; deviceId?: string } = {}
  ) => {
    const { id, bindingHash, revision } = runtime.escalations
      .list()
      .find((e) => e.state === 'open')!;
    const opened = runtime.escalations.open(deviceId, id);
    if (!opened.success) throw new Error(opened.error.type);
    const { nonce, expiresAt } = opened.data.nonce;
    const binding = { requestId: id, choiceId, bindingHash, revision, deviceId, expiresAt, nonce };
    const proof = by.sign(await verdictChallenge(binding), options);
    const answered = await runtime.escalations.answer(
      { role: 'phone', deviceId },
      { binding, proof },
      async () => true
    );
    if (!answered.success) throw new Error(answered.error.type);
    return id;
  };
  const state = (id: string) => runtime.escalations.list().find((e) => e.id === id)?.state;
  return {
    ...d,
    runtime,
    client,
    publish,
    phone,
    only,
    offered,
    answer,
    state,
    offline() {
      reachable = false;
      sockets.at(-1)!.close();
    },
    online: () => void (reachable = true),
  };
}

describe('phone answers to ACP permissions', () => {
  it.each([
    ['allow-once', 'opt-allow'],
    ['deny', 'opt-deny'],
  ])('applies %s to exactly the request that was shown', async (choiceId, optionId) => {
    const h = await withHost();
    await h.offered();
    expect(h.only()).toMatchObject({ kind: 'permission', bound: permission().bound });
    const id = await h.answer(choiceId);
    await vi.waitFor(() => expect(h.state(id)).toBe('applied'));
    expect(h.resolvePermission.mock.calls).toEqual([['c1', 'r1', optionId]]);
    await h.tick();
    expect(h.only().state).toBe('applied');
  });

  it('answers `stale` when the tool input changed, and offers the new one', async () => {
    const h = await withHost();
    await h.offered();
    h.local.pending = [permission('rm -rf /', 'r2')];
    const id = await h.answer('allow-once');
    await vi.waitFor(() => expect(h.state(id)).toBe('stale'));
    expect(h.resolvePermission).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(h.runtime.escalations.list().find((e) => e.state === 'open')?.bound).toEqual(
        permission('rm -rf /').bound
      )
    );
  });

  it.each<[string, SignOptions & { by?: Phone; deviceId?: string }]>([
    ['made with another key', { by: createVirtualAuthenticator(HOST) }],
    ['from a phone not pinned here', { deviceId: 'phone-2' }],
    ['for another origin', { origin: 'https://evil.example' }],
    ['for another RP ID', { rpId: 'evil.example' }],
    ['of another type', { type: 'webauthn.create' }],
    ['without user verification', { uv: false }],
  ])('refuses an assertion %s that the host let through', async (_, options) => {
    const h = await withHost();
    await h.offered();
    const id = await h.answer('allow-once', options);
    await vi.waitFor(() => expect(h.state(id)).toBe('stale'));
    await h.tick();
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect(h.local.pending).toHaveLength(1); // the band still has it
    expect(h.only().state).toBe('stale'); // and the phone is not asked again
  });

  it('withdraws only the phone offer on expiry; the band still answers', async () => {
    const h = await withHost();
    await h.offered();
    await h.clock.advanceBy(TEN_MINUTES);
    await vi.waitFor(async () => {
      await h.tick();
      expect(h.only()).toMatchObject({ state: 'expired', settledAt: expect.any(Number) });
    });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect(await h.resolvePermission('c1', 'r1', 'opt-allow')).toBe(true);
    await h.tick();
    expect(h.only().state).toBe('expired');
  });

  it('retracts the offer when the band answered', async () => {
    const h = await withHost();
    await h.offered();
    h.local.pending = [];
    await h.tick();
    await vi.waitFor(() =>
      expect(h.only()).toMatchObject({ state: 'retracted', retractReason: 'resolved' })
    );
  });

  it('shows `answered` while this computer is away, and applies it on return (F9)', async () => {
    const h = await withHost();
    await h.offered();
    h.offline();
    const id = await h.answer('allow-once');
    await h.tick();
    expect(h.state(id)).toBe('answered');
    expect(h.resolvePermission).not.toHaveBeenCalled();
    h.online();
    await vi.waitFor(async () => {
      await h.clock.advanceBy(1_000);
      expect(h.state(id)).toBe('applied');
    });
    expect(h.resolvePermission).toHaveBeenCalledOnce();
  });

  it('publishes what is pending again after a reconnect, without a duplicate', async () => {
    const h = await withHost();
    await h.offered();
    await h.tick();
    const { id } = h.only();
    const before = h.publish.mock.calls.length;
    h.offline();
    h.online();
    await vi.waitFor(async () => {
      await h.clock.advanceBy(1_000);
      expect(h.publish.mock.calls.length).toBeGreaterThan(before);
    });
    await h.tick();
    expect(h.only()).toMatchObject({ id, state: 'open', revision: 0 });
    await h.answer('allow-once'); // the new subscription carries verdicts
    await vi.waitFor(() => expect(h.state(id)).toBe('applied'));
  });

  it('still hears verdicts when the first connection drops while it subscribes', async () => {
    const h = await withHost({ dropFirst: true });
    await vi.waitFor(async () => {
      await h.clock.advanceBy(1_000);
      expect(h.only().state).toBe('open');
    });
    const id = await h.answer('allow-once');
    await vi.waitFor(() => expect(h.state(id)).toBe('applied'));
  });

  it('keeps a request in the app when the phone could not show it, or "once" is unclear', async () => {
    const h = await withHost();
    await h.offered();
    const { bound: _, ...unbound } = permission();
    for (const pending of [
      unbound,
      { ...permission(), options: permission().options.slice(0, 1) },
    ]) {
      h.local.pending = [pending];
      await h.tick();
      await vi.waitFor(() => expect(h.only().state).toBe('retracted'));
    }
  });

  it('tells the phone about an attended terminal prompt, with nothing to approve', async () => {
    const h = await withHost();
    h.local.pending = [];
    h.local.questions = [session];
    await h.tick();
    await vi.waitFor(() =>
      expect(h.runtime.escalations.list().find((e) => e.state === 'open')).toMatchObject({
        kind: 'question',
        choices: [{ id: 'later' }],
        bound: { type: 'subject', key: 'session:c1' },
      })
    );
  });
});

/** A host that says whatever it likes. */
async function withHostileHost() {
  const d = await desktop();
  const phone = createVirtualAuthenticator(HOST);
  await d.pin(phone, 'phone-1');
  let revision = 0;
  let deliver: (verdict: Verdict) => void = () => {};
  const settle = vi.fn<EscalationPublisher['settle']>(async () => {});
  const publish = vi.fn<EscalationPublisher['publish']>(async () =>
    ok({ id: 'e1', deduped: true, revision })
  );
  const publisher: EscalationPublisher = {
    publish,
    settle,
    retract: async () => {},
    onVerdict: (handler) => {
      deliver = handler;
      return () => {};
    },
  };
  const verdict = async (overrides: Partial<VerdictBinding> = {}): Promise<Verdict> => {
    const { bound } = d.local.pending[0] ?? permission();
    const binding: VerdictBinding = {
      requestId: 'e1',
      choiceId: 'allow-once',
      bindingHash: await bindingHash(bound!),
      revision,
      deviceId: 'phone-1',
      expiresAt: d.clock.now() + 60_000,
      nonce: 'nonce-'.padEnd(43, 'a'),
      ...overrides,
    };
    const proof = phone.sign(await verdictChallenge(binding));
    return { id: 'e1', choiceId: binding.choiceId, expired: false, proof, binding };
  };
  const settled = async (verdictToSend: Verdict) => {
    settle.mockClear();
    deliver(verdictToSend);
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    return settle.mock.calls[0]![1];
  };
  return {
    ...d,
    publisher,
    publish,
    verdict,
    settled,
    setRevision: (next: number) => void (revision = next),
    /** Until the bridge has published `count` times. */
    published: (count: number) =>
      vi.waitFor(async () => {
        await d.tick();
        expect(publish.mock.calls.length).toBeGreaterThanOrEqual(count);
      }),
  };
}

describe('a host that is not honest', () => {
  it('cannot replay a verdict, also not after a restart', async () => {
    const h = await withHostileHost();
    const { stop } = h.start(h.publisher);
    await h.published(1);
    const first = await h.verdict();
    expect(await h.settled(first)).toBe('applied');
    expect(h.resolvePermission).toHaveBeenCalledOnce();

    stop();
    // The agent asks for the very same thing, and the host gives it the same id.
    h.local.pending = [permission('ls', 'r2')];
    h.start(h.publisher);
    await h.published(2);
    await h.settled(first);
    await h.tick();
    expect(h.resolvePermission).toHaveBeenCalledOnce();
    expect(h.local.pending).toHaveLength(1);
  });

  it('cannot use a verdict for an older revision, nor count backwards', async () => {
    const h = await withHostileHost();
    const { stop } = h.start(h.publisher);
    await h.published(1);
    const old = await h.verdict();
    h.setRevision(1);
    h.local.pending = [permission('rm -rf /', 'r2')];
    await h.published(2);
    expect(await h.settled(old)).toBe('stale');
    expect(h.local.pending).toHaveLength(1);

    stop();
    h.setRevision(0);
    h.local.pending = [permission('ls', 'r3')];
    h.start(h.publisher);
    await h.published(3);
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalled());
    expect(await h.settled(old)).toBe('stale');
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });

  it('cannot stretch the offer past the deadline kept here', async () => {
    const h = await withHostileHost();
    h.start(h.publisher);
    await h.published(1);
    await h.clock.advanceBy(TEN_MINUTES);
    expect(await h.settled(await h.verdict())).toBe('expired');
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });

  it('cannot swap the request, the choice or the payload under a signature', async () => {
    for (const swap of [
      { requestId: 'e2' },
      { choiceId: 'later' },
      { bindingHash: '0'.repeat(64) },
      { revision: 7 },
    ]) {
      const h = await withHostileHost();
      h.start(h.publisher);
      await h.published(1);
      expect(await h.settled(await h.verdict(swap))).toBe('stale');
      expect(h.resolvePermission).not.toHaveBeenCalled();
    }
  });
});

describe('the verdict record', () => {
  it('is written before acting: no record, no action', async () => {
    const h = await withHostileHost();
    let broken = false;
    h.start(h.publisher, {
      records: {
        get: h.records.get,
        put: async (id, record) => {
          if (broken) throw new Error('disk full');
          await h.records.put(id, record);
        },
      },
    });
    await h.published(1);
    broken = true;
    const verdict = await h.verdict();
    await expect(h.settled(verdict)).rejects.toThrow();
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalled();
  });

  it('spends the nonce even when the app died before the outcome was known', async () => {
    const h = await withHostileHost();
    h.start(h.publisher);
    await h.published(1);
    const verdict = await h.verdict();
    const { nonce } = verdict.binding!;
    await h.records.put('e1', { revision: 0, acted: [{ nonce, outcome: null }] });
    expect(await h.settled(verdict)).toBe('stale');
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });

  it('that cannot be read stops the answer instead of counting as new', async () => {
    const h = await withHostileHost();
    h.start(h.publisher);
    await h.published(1);
    const verdict = await h.verdict();
    await h.db.update(kv).set({ value: '{' });
    await expect(h.settled(verdict)).rejects.toThrow();
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });
});
