/** V-05 end to end: the service, the real client, and a host over in-memory sockets. */
import {
  createInMemoryFactoryRuntime,
  type Escalation,
  type EscalationInput,
  type HostCaps,
} from '@emdash/core/runtimes/factory/api';
import { err, ok, type Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { ManualClock } from '@emdash/shared/testing';
import { WireError, type WebSocketLike } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { afterEach, expect, it, vi } from 'vitest';
import type { BrainError, BrainJobView } from '@core/features/brain/api';
import {
  createFactoryClient,
  PresenceRefusedError,
} from '@core/features/machines/node/factory-identity/client';
import { createFactoryIdentity } from '@core/features/machines/node/factory-identity/identity';
import { acceptSocket, memorySink, socketPair } from './factory-host-fixture';
import {
  createMissionControlHost,
  HOST_POLL_MS,
  LEASE_POLL_MS,
  medianAnswerMs,
} from './mission-control-host';

const HOST = 'nb.example.ts.net';
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const noSubject = { projectId: null, taskId: null, jobId: null, conversationId: null, url: null };
const draft = (text = 'Thanks!'): EscalationInput => ({
  kind: 'draft',
  title: 'Reply on o/r#1',
  body: 'A reply is suggested.',
  untrustedText: 'please look <img src=x onerror=alert(1)>',
  subject: noSubject,
  bound: {
    type: 'draft',
    eventId: 'e1',
    target: { source: 'github', container: 'o/r#1', thread: null },
    text,
  },
  recommended: null,
  dedupeKey: 'draft:o/r#1',
});

async function setup() {
  const clock = new ManualClock(1_000_000_000);
  const runtime = createInMemoryFactoryRuntime({ clock, config: { stateDir: '', rpId: HOST } });
  const identity = createFactoryIdentity(memorySink().sink);
  const desktopId = await identity.publicKey();
  runtime.devices.authorizeDesktop(desktopId, 'Mac');
  const confirmPresence = vi.fn(async (_reason: string) => true);
  const sockets: WebSocketLike[] = [];
  const link: { up: boolean; apiVersion?: string } = { up: true };
  const client = createFactoryClient({
    gatewayUrl: `https://${HOST}`,
    identity,
    confirmPresence,
    clock,
    openSocket: () => {
      const [near, far] = socketPair();
      const { up, apiVersion } = link;
      if (up) acceptSocket(runtime, far, (c) => (apiVersion ? { ...c, apiVersion } : c));
      else queueMicrotask(() => near.close());
      sockets.push(near);
      return near;
    },
  });
  const brain = {
    pauseFactory: vi.fn(async (_reason: string) => ok<void>()),
    // As `BrainService` does it with J-05's `resumeWithHost`.
    resumeFactory: vi.fn(async (): Promise<Result<void, BrainError>> => {
      try {
        const told = await client.withPresence('resume', (api) => api.factory.resume());
        return told.success ? ok<void>() : err({ type: 'unavailable', message: 'no answer' });
      } catch (error) {
        const type = error instanceof PresenceRefusedError ? 'forbidden' : 'unavailable';
        return err({ type, message: 'no' });
      }
    }),
  };
  const jobs: BrainJobView[] = [];
  const scope = createScope({ label: 'test' });
  const service = createMissionControlHost({
    factoryHost: {
      follow: (start) => start({ client, identity } as never),
    },
    brain,
    jobs: () => jobs,
    longHeldLeases: () => [],
    scope,
    clock,
    onError: () => {},
  });
  cleanups.push(
    () => runtime.dispose(),
    () => client.dispose(),
    () => scope.dispose()
  );
  const state = () => peek(service.state)!;
  await vi.waitFor(() => expect(state().connection).toBe('connected'));
  const publish = async (input: EscalationInput) => {
    const producer =
      input.kind === 'draft'
        ? { role: 'monitor' as const, deviceId: null }
        : input.kind === 'host'
          ? { role: 'host' as const, deviceId: null }
          : { role: 'desktop' as const, deviceId: desktopId };
    const result = await runtime.escalations.publish(producer, input);
    if (!result.success) throw new Error(result.error.type);
    await vi.waitFor(() =>
      expect(state().escalations.some((e) => e.id === result.data.id)).toBe(true)
    );
    return state().escalations.find((e) => e.id === result.data.id)!;
  };
  const stored = (id: string) => runtime.escalations.list().find((e) => e.id === id)!;
  return {
    clock,
    runtime,
    confirmPresence,
    sockets,
    link,
    brain,
    jobs,
    service,
    state,
    publish,
    stored,
  };
}

const shown = (e: { id: string; bindingHash: string; revision: number }, choiceId: string) => ({
  id: e.id,
  bindingHash: e.bindingHash,
  revision: e.revision,
  choiceId,
});

it('sends a draft only once presence is confirmed, and as the desktop', async () => {
  const { service, publish, stored, confirmPresence } = await setup();
  const e = await publish(draft());
  confirmPresence.mockResolvedValueOnce(false);
  expect(await service.answer(shown(e, 'send'))).toMatchObject({ error: { type: 'presence' } });
  expect(stored(e.id).state).toBe('open');

  expect(await service.answer(shown(e, 'send'))).toMatchObject({ success: true });
  expect(stored(e.id).answer).toMatchObject({ choiceId: 'send', role: 'desktop' });
});

it('discards a draft without a question', async () => {
  const { service, publish, stored, confirmPresence } = await setup();
  const e = await publish(draft());
  expect(await service.answer(shown(e, 'discard'))).toMatchObject({ success: true });
  expect(stored(e.id).answer?.choiceId).toBe('discard');
  expect(confirmPresence).not.toHaveBeenCalled();
});

it('refuses to send a text that is not the one on screen', async () => {
  const { service, runtime, publish, stored } = await setup();
  const e = await publish(draft('one'));
  await runtime.escalations.publish({ role: 'monitor', deviceId: null }, draft('two'));
  expect(await service.answer(shown(e, 'send'))).toMatchObject({ error: { type: 'changed' } });
  expect(stored(e.id).state).toBe('open');
});

it('drops a request answered elsewhere, and never allows a tool from here', async () => {
  const { service, runtime, publish, state, stored } = await setup();
  const e = await publish({
    ...draft(),
    kind: 'permission',
    untrustedText: null,
    subject: { ...noSubject, taskId: 't1' },
    bound: {
      type: 'tool',
      provider: 'claude',
      toolName: 'Bash',
      toolCallId: 'c',
      inputJson: '{}',
      sessionEpoch: 'x',
    },
    dedupeKey: 'permission:session:c1:c',
  });
  expect(await service.answer(shown(e, 'allow-once'))).toMatchObject({
    error: { type: 'refused' },
  });
  expect(await service.answer(shown(e, 'later'))).toMatchObject({ success: true });
  expect(stored(e.id)).toMatchObject({ state: 'open', urgency: 'digest' });

  runtime.escalations.retract(e.producerDeviceId, e.id, 'resolved');
  await vi.waitFor(() => expect(state().escalations).toEqual([]));
});

it('pauses both sides, and keeps this Mac paused when the host does not answer', async () => {
  const { clock, service, runtime, brain, state, sockets, link } = await setup();
  expect(await service.pause({ reason: 'lunch' })).toMatchObject({ success: true });
  expect(brain.pauseFactory).toHaveBeenCalledWith('lunch');
  expect(runtime.heartbeat.current().paused).toBe(true);
  await vi.waitFor(() => expect(state().status?.host.paused).toBe(true));

  link.up = false;
  sockets.at(-1)!.close();
  const second = service.pause({ reason: 'again' });
  await vi.waitFor(async () => {
    await clock.advanceBy(HOST_POLL_MS);
    expect(state().connection).toBe('unreachable');
  });
  expect(await second).toMatchObject({ error: { type: 'unreachable' } });
  expect(brain.pauseFactory).toHaveBeenLastCalledWith('again');

  link.up = true;
  await vi.waitFor(async () => {
    await clock.advanceBy(HOST_POLL_MS);
    expect(state().connection).toBe('connected');
  });
});

it('says the versions differ when a connected host comes back on another major version', async () => {
  const { clock, state, sockets, link } = await setup();
  link.apiVersion = '2.0';
  sockets.at(-1)!.close();
  await vi.waitFor(async () => {
    await clock.advanceBy(HOST_POLL_MS);
    expect(state().connection).toBe('version_mismatch');
  });
  expect(sockets).toHaveLength(2);
  await clock.advanceBy(2 * HOST_POLL_MS);
  expect(state().connection).toBe('version_mismatch');
});

it('says the versions differ when the host was unreachable first', async () => {
  const { clock, state, sockets, link } = await setup();
  link.up = false;
  sockets.at(-1)!.close();
  await vi.waitFor(async () => {
    await clock.advanceBy(HOST_POLL_MS);
    expect(state().connection).toBe('unreachable');
  });
  Object.assign(link, { up: true, apiVersion: '2.0' });
  await vi.waitFor(async () => {
    await clock.advanceBy(HOST_POLL_MS);
    expect(state().connection).toBe('version_mismatch');
  });
});

it('resumes with one question, and says why when it did not', async () => {
  const { service, runtime, brain, confirmPresence } = await setup();
  await service.pause({ reason: 'lunch' });
  confirmPresence.mockResolvedValueOnce(false);
  expect(await service.resume({})).toMatchObject({ error: { type: 'presence' } });
  expect(runtime.heartbeat.current().paused).toBe(true);

  confirmPresence.mockClear();
  expect(await service.resume({})).toMatchObject({ success: true });
  expect(confirmPresence).toHaveBeenCalledOnce();
  expect(runtime.heartbeat.current().paused).toBe(false);

  brain.resumeFactory.mockResolvedValueOnce(err({ type: 'unavailable', message: 'no answer' }));
  expect(await service.resume({})).toMatchObject({ error: { type: 'unreachable' } });
});

it('reads and saves the host settings, each save behind presence', async () => {
  const { service, runtime, confirmPresence } = await setup();
  const before = await service.settings({});
  expect(before).toMatchObject({
    data: { caps: { maxPushesPerDay: 5 }, monitor: { config: { slack: null } } },
  });
  const caps: HostCaps = { quietHours: null, maxPushesPerDay: 2, digestPushAtQuietEnd: true };
  const slack = { channels: ['C1'], dmsAndMentionsOnly: true, sendAllowed: true };
  const config = { github: null, linear: null, slack };
  confirmPresence.mockResolvedValue(false);
  expect(await service.saveCaps(caps)).toMatchObject({ error: { type: 'presence' } });
  expect(await service.saveMonitor(config)).toMatchObject({ error: { type: 'presence' } });
  expect(await service.settings({})).toEqual(before);

  confirmPresence.mockResolvedValue(true);
  expect(await service.saveCaps(caps)).toMatchObject({ success: true });
  expect(await service.saveMonitor(config)).toMatchObject({ success: true });
  expect(runtime.delivery.hostCaps()).toEqual(caps);
  expect(await service.settings({})).toMatchObject({ data: { caps, monitor: { config } } });
});

it('says a host is too old for its sources only when the host itself says so', async () => {
  const { service, runtime, sockets, link } = await setup();
  const settings = vi.spyOn(runtime.monitor, 'settings');
  settings.mockImplementationOnce(() => {
    throw new WireError('HANDLER_ERROR', 'forbidden: monitor.config');
  });
  expect(await service.settings({})).toMatchObject({ data: { monitor: null } });

  settings.mockImplementationOnce(() => {
    link.up = false;
    sockets.at(-1)!.close();
    throw new Error('gone');
  });
  expect(await service.settings({})).toMatchObject({ error: { type: 'unreachable' } });
});

it('counts pushes per factory job and the median time to answer', async () => {
  const { clock, service, runtime, jobs, publish } = await setup();
  const status = runtime.monitor.status();
  vi.spyOn(runtime.monitor, 'status').mockReturnValue({
    ...status,
    push: { ...status.push, pushesToday: 1, pushesThisWeek: 3 },
  });
  const job = (over: object) => ({
    taskId: 'factory-j',
    proposed: false,
    updatedAt: clock.now(),
    ...over,
  });
  jobs.push(
    ...([
      job({}),
      job({}),
      job({ taskId: null }),
      job({ proposed: true }),
      job({ updatedAt: 0 }),
    ] as never[])
  );
  expect(await service.stats({})).toMatchObject({
    data: { pushesToday: 1, pushesThisWeek: 3, pingsPerJob: 1.5, medianAnswerMs: null },
  });
  // A draft waits in the digest on purpose: its answer says nothing about response time.
  await service.answer(shown(await publish(draft()), 'discard'));
  expect(await service.stats({})).toMatchObject({ data: { medianAnswerMs: null } });
});

it('takes the median of the requests that push', () => {
  const answered = (kind: Escalation['kind'], ms: number) =>
    ({ kind, createdAt: 100, answer: { at: 100 + ms } }) as Escalation;
  const list = [answered('permission', 30), answered('question', 10), answered('draft', 9_999)];
  expect(medianAnswerMs(list)).toBe(20);
  expect(medianAnswerMs([...list, answered('permission', 1_000)])).toBe(30);
});

it('keeps the desktop-only behaviour without a gateway', async () => {
  const scope = createScope({ label: 'test' });
  cleanups.push(() => scope.dispose());
  const brain = {
    pauseFactory: vi.fn(async () => ok<void>()),
    resumeFactory: vi.fn(async () => err({ type: 'forbidden' as const, message: 'no' })),
  };
  const clock = new ManualClock(1_000_000_000);
  let leases = [{ id: '0:1', pid: 7, folder: 'fix-login' }];
  const service = createMissionControlHost({
    factoryHost: undefined,
    brain,
    jobs: () => [],
    longHeldLeases: () => leases,
    scope,
    clock,
    onError: () => {},
  });
  expect(peek(service.state)).toBeNull();
  // The gate slots are this Mac's own.
  await vi.waitFor(() => expect(peek(service.leases)).toEqual(leases));
  leases = [];
  await clock.advanceBy(LEASE_POLL_MS);
  await vi.waitFor(() => expect(peek(service.leases)).toEqual([]));
  expect(await service.pause({ reason: 'x' })).toMatchObject({ success: true });
  expect(await service.resume({})).toMatchObject({ error: { type: 'presence' } });
  expect(await service.settings({})).toMatchObject({ error: { type: 'unavailable' } });
});
