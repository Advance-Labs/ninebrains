/**
 * One controller per connection: the session's role, checked against `FACTORY_ACCESS` for every
 * call and live topic. The gateway (N-03) serves exactly this.
 */
import { err, ok } from '@emdash/shared';
import { createController, WireError, type Controller } from '@emdash/wire/rpc';
import { canonicalJson, sha256, sha256Hex } from './canonical';
import { FACTORY_ACCESS, factoryContract, type FactoryAccess } from './contract';
import { UV_SESSION_MS } from './devices';
import { groupDigest } from './digest';
import type { VerdictProof } from './escalations';
import type { FactoryRuntime } from './runtime';

export interface FactorySession {
  role: 'phone' | 'desktop' | 'none';
  deviceId: string | null;
  connNonce: string;
  /** Phone: end of the UV session on this connection, host clock. */
  uvUntil: number;
  /** `auth.uv` is once per connection: its challenge is fixed, so a second one is a replay. */
  uvSpent?: boolean;
  /** Phone paused with an assertion here: the transport must end when the factory resumes. */
  pauseSpent?: boolean;
  /** A live read is only checked when it attaches: the transport must end with the UV session. */
  onUv?: (until: number) => void;
}

export function factoryAccessFor(path: string): FactoryAccess | undefined {
  const key = Object.keys(FACTORY_ACCESS).find((k) => path === k || path.startsWith(`${k}.`));
  return key === undefined ? undefined : FACTORY_ACCESS[key];
}

export function isAllowed(runtime: FactoryRuntime, session: FactorySession, path: string): boolean {
  const access = factoryAccessFor(path);
  if (!access) return false;
  if (session.role === 'none') return access.none === true;
  const device = session.deviceId ? runtime.devices.get(session.deviceId) : null;
  if (!device || device.revokedAt !== null) return false;
  if (session.role === 'desktop') return access.desktop === true;
  if (access.phone === 'uv') return runtime.clock.now() < session.uvUntil;
  return access.phone === 'session';
}

export function createFactoryController(
  runtime: FactoryRuntime,
  session: FactorySession
): Controller {
  const { escalations, devices, fleet, heartbeat, delivery, monitor, proposals, push, live } =
    runtime;
  const deviceId = () => session.deviceId!;

  const checkAssertion = async (proof: VerdictProof, challenge: Uint8Array) => {
    const device = devices.get(deviceId());
    if (!device || !(await runtime.verifier.assertion(device, proof, challenge))) return false;
    const signCount = runtime.verifier.signCount?.(proof);
    return signCount === undefined || devices.noteSignCount?.(device.id, signCount) !== false;
  };
  /** Written before the change: who asked, and the hash of exactly what they set. */
  const auditConfig = async (detail: string, value: unknown) =>
    runtime.audit.append({
      at: runtime.clock.now(),
      type: 'configure',
      deviceId: session.deviceId,
      requestId: null,
      bindingHash: await sha256Hex(canonicalJson(value)),
      detail,
    });
  const challengeFor = (op: 'uv' | 'factory.pause') =>
    sha256(canonicalJson({ op, connNonce: session.connNonce }));
  const openUv = () => {
    session.uvUntil = runtime.clock.now() + UV_SESSION_MS;
    session.onUv?.(session.uvUntil);
    return session.uvUntil;
  };

  const inner = createController(factoryContract, {
    auth: {
      hello: () => err({ type: 'unauthorized' as const }), // only the first frame (./handshake)
      uv: async ({ assertion }) => {
        if (!(await checkAssertion(assertion, await challengeFor('uv')))) {
          return err({ type: 'bad_signature' as const });
        }
        // Checked after the await, so two racing calls cannot both pass.
        if (session.uvSpent) return err({ type: 'nonce_used' as const });
        session.uvSpent = true;
        return ok({ expiresAt: openUv() });
      },
    },
    escalations: {
      publish: (input) => escalations.publish({ role: 'desktop', deviceId: deviceId() }, input),
      verdicts: live.verdictsFor(session.deviceId ?? ''),
      settle: ({ id, outcome }) => escalations.settle(deviceId(), id, outcome),
      retract: ({ id, reason }) => escalations.retract(deviceId(), id, reason),
      list: live.list.host,
      open: ({ id }) => escalations.open(deviceId(), id),
      answer: async (input) => {
        const result = await escalations.answer(
          { role: session.role === 'phone' ? 'phone' : 'desktop', deviceId: deviceId() },
          input,
          checkAssertion
        );
        if (result.success && session.role === 'phone') openUv(); // a valid answer refreshes it
        return result;
      },
    },
    fleet: {
      publish: (input) => {
        fleet.publish(deviceId(), input);
        return ok();
      },
      rows: live.rows.host,
      counts: live.counts.host,
    },
    digest: { list: ({ since }) => ok(groupDigest(fleet.digest(since))) },
    proposals: {
      list: () => ok(proposals.list()),
      consume: ({ id }) => proposals.settle(id, 'consumed'),
      dismiss: ({ id }) => proposals.settle(id, 'dismissed'),
    },
    monitor: {
      status: () => ok(monitor.status()),
      config: () =>
        monitor.settings ? ok(monitor.settings()) : err({ type: 'unavailable' as const }),
      configure: async (config) => {
        await auditConfig('monitor.configure', config);
        monitor.configure(config);
        return ok();
      },
    },
    hostCaps: {
      get: () => ok(delivery.hostCaps()),
      set: async (caps) => {
        await auditConfig('hostCaps.set', caps);
        delivery.setHostCaps(caps);
        return ok();
      },
    },
    factory: {
      pause: async ({ reason, assertion }) => {
        if (session.role === 'phone') {
          if (
            !(assertion && (await checkAssertion(assertion, await challengeFor('factory.pause'))))
          ) {
            return err({ type: 'bad_signature' as const });
          }
          session.pauseSpent = true;
        }
        heartbeat.pause(deviceId(), reason);
        return ok();
      },
      resume: () => {
        heartbeat.resume(deviceId());
        return ok();
      },
    },
    devices: {
      createPhonePairing: ({ codeHash }) => ok(devices.createPairing(codeHash)),
      pending: live.pending.host,
      activate: ({ id }) => devices.activate(id),
      register: (input) => devices.register(input),
      list: () => ok(devices.list()),
      revoke: ({ id }) => devices.revoke(id),
      pushKey: async () => ok({ applicationServerKey: await push.applicationServerKey() }),
      setPushSubscription: (sub) => devices.setPushSubscription(deviceId(), sub),
    },
    heartbeat: live.beat.host,
  });

  return {
    async call(path, input, meta) {
      if (!isAllowed(runtime, session, path)) {
        throw new WireError('HANDLER_ERROR', `forbidden: ${path}`);
      }
      return await inner.call(path, input, meta);
    },
    resolveLive: (topic) =>
      isAllowed(runtime, session, topic.split('|')[0]!) ? inner.resolveLive(topic) : null,
    acquireLive: (topic) =>
      isAllowed(runtime, session, topic.split('|')[0]!) ? inner.acquireLive(topic) : null,
    // The live hosts belong to the runtime, not to one connection.
    dispose: async () => {},
  };
}
