import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { createDevices } from '.';
import {
  canonicalJson,
  createFactoryController,
  createInMemoryFactoryRuntime,
  sha256,
  sha256Hex,
  verdictChallenge,
  type AuditEntry,
  type EscalationInput,
  type FactorySession,
  type VerdictBinding,
} from '../../api';
import { checkPhoneRegistration, verifyPhoneVerdict } from '../../api/webauthn';
import { describeFactoryRules, permissionInput } from '../../testing/rules';
import { createVirtualAuthenticator } from '../../testing/virtual-authenticator';
import { createAudit } from '../audit';
import { createVerifier } from '../auth';
import { createEscalations } from '../escalations';

const RP_ID = 'host.example.ts.net';
const MINUTE = 60_000;
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-devices-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// The C0-C rules suite, unchanged, over the SQLite devices.
describeFactoryRules({
  parts: { devices: (deps) => createDevices({ ...deps, config: { stateDir: tempDir() } }) },
});

/** The real devices, verifier, escalations and audit log of one host. */
function host(stateDir = tempDir(), clock = new ManualClock(1_000_000)) {
  const runtime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir, rpId: RP_ID },
    parts: {
      audit: createAudit,
      verifier: createVerifier,
      devices: createDevices,
      escalations: createEscalations,
    },
  });
  const { devices } = runtime;
  const mac = devices.authorizeDesktop('desktop-key', 'Mac');
  runtime.escalations.noteEpoch(mac.id, 'e1');

  const audit = () =>
    readFileSync(join(stateDir, 'audit', 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AuditEntry);

  const pair = async (code = 'code', key = createVirtualAuthenticator(RP_ID)) => {
    devices.createPairing(await sha256Hex(code));
    const registered = await devices.register(key.register(code));
    if (!registered.success) throw new Error(registered.error.type);
    return { key, ...registered.data };
  };
  const activePhone = async (
    code?: string,
    key?: ReturnType<typeof createVirtualAuthenticator>
  ) => {
    const phone = await pair(code, key);
    devices.activate(phone.deviceId);
    return phone;
  };
  const session = (deviceId: string, role: 'phone' | 'desktop' = 'phone') => {
    const state: FactorySession = { role, deviceId, connNonce: 'conn', uvUntil: 0 };
    const controller = createFactoryController(runtime, state);
    return (path: string, input: unknown) => controller.call(path, input);
  };
  const uv = async (key: ReturnType<typeof createVirtualAuthenticator>, options = {}) => ({
    assertion: key.sign(await sha256(canonicalJson({ op: 'uv', connNonce: 'conn' })), options),
  });
  const publish = async (input: EscalationInput = permissionInput()) => {
    const result = await runtime.escalations.publish({ role: 'desktop', deviceId: mac.id }, input);
    if (!result.success) throw new Error(result.error.type);
    return result.data.id;
  };
  const bind = (deviceId: string, id: string, choiceId = 'allow-once'): VerdictBinding => {
    const opened = runtime.escalations.open(deviceId, id);
    if (!opened.success) throw new Error(opened.error.type);
    const { escalation, nonce } = opened.data;
    const { bindingHash, revision } = escalation;
    return { requestId: id, choiceId, bindingHash, revision, deviceId, ...nonce };
  };
  return {
    ...runtime,
    runtime,
    clock,
    stateDir,
    mac,
    audit,
    pair,
    activePhone,
    session,
    uv,
    publish,
    bind,
  };
}
type Host = ReturnType<typeof host>;

const refused = (type: string) => ({ success: false, error: { type } });

describe('phone pairing on the host', () => {
  it('stores the device token only as a hash', async () => {
    const h = host();
    const { token, deviceId } = await h.activePhone();
    expect((await h.devices.authenticatePhone(token))?.id).toBe(deviceId);
    const files = readdirSync(h.stateDir, { recursive: true, withFileTypes: true });
    const bytes = files
      .filter((file) => file.isFile())
      .map((file) => readFileSync(join(file.parentPath, file.name), 'latin1'))
      .join('');
    expect(bytes).toContain(await sha256Hex(token));
    expect(bytes).not.toContain(token);
  });

  it('refuses a reused and an expired pairing code', async () => {
    const h = host();
    const key = createVirtualAuthenticator(RP_ID);
    expect(await h.devices.register(key.register('never-issued'))).toEqual(refused('bad_code'));
    await h.pair();
    expect(await h.devices.register(key.register('code'))).toEqual(refused('pairing_voided'));

    h.devices.createPairing(await sha256Hex('late'));
    await h.clock.advanceBy(10 * MINUTE);
    expect(await h.devices.register(key.register('late'))).toEqual(refused('bad_code'));
  });

  it('forgets a phone nobody activated once its code expired', async () => {
    const h = host();
    const { deviceId } = await h.pair();
    await h.clock.advanceBy(10 * MINUTE);
    h.devices.createPairing(await sha256Hex('next'));
    expect(h.devices.pending()).toEqual([]);
    expect(h.devices.activate(deviceId)).toEqual(refused('not_found'));
  });

  it('a second registration voids the pairing and a relay with only the code hash is never pinned', async () => {
    const h = host();
    const first = await h.activePhone();
    const other = createVirtualAuthenticator(RP_ID);
    expect(await h.devices.register(other.register('code'))).toEqual(refused('pairing_voided'));
    expect(await h.devices.authenticatePhone(first.token)).toBeNull();
    expect(h.devices.get(first.deviceId)?.revokedAt).not.toBeNull();

    // The relay saw the hash, not the code: its own key, its own guess at everything else.
    const code = 'the-real-code';
    const relayed = { ...other.register('a guess'), codeHash: await sha256Hex(code) };
    const check = (registration: typeof relayed) =>
      checkPhoneRegistration({ code, registration, rpId: RP_ID });
    expect(await check(relayed)).toBeNull(); // challenge not derived from the code
    const genuine = first.key.register(code);
    expect(await check({ ...genuine, mac: relayed.mac })).toBeNull(); // no MAC under the code
    expect(await check({ ...other.register(code), mac: genuine.mac })).toBeNull(); // swapped key
    expect(await check(first.key.register(code, { origin: 'https://evil.test' }))).toBeNull();
    expect(await check(genuine)).toMatchObject({
      fingerprint: expect.stringMatching(/^\d{3} \d{3}$/),
    });
  });

  it('shows the desktop a registration that a racing second one voided, already revoked', async () => {
    const h = host();
    const key = createVirtualAuthenticator(RP_ID);
    h.devices.createPairing(await sha256Hex('raced'));
    const results = await Promise.all([
      h.devices.register(key.register('raced')),
      h.devices.register(key.register('raced')),
    ]);
    expect(results).toEqual([refused('pairing_voided'), refused('pairing_voided')]);
    const [pending] = h.devices.pending();
    expect(h.devices.get(pending!.deviceId)?.revokedAt).not.toBeNull();
    expect(h.devices.activate(pending!.deviceId)).toEqual(refused('not_found'));
    await h.clock.advanceBy(10 * MINUTE);
    h.devices.createPairing(await sha256Hex('next'));
    expect(h.devices.pending()).toEqual([]);
  });

  it('refuses a registration without UV, from another origin or for another RP ID', async () => {
    const h = host();
    for (const [i, options] of [
      { uv: false },
      { origin: 'https://evil.test' },
      { rpId: 'evil.test' },
      { type: 'webauthn.get' },
    ].entries()) {
      const code = `code-${i}`;
      h.devices.createPairing(await sha256Hex(code));
      const registration = createVirtualAuthenticator(RP_ID).register(code, options);
      expect(await h.devices.register(registration)).toEqual(refused('bad_signature'));
    }
  });

  it('sees a desktop that another process authorized, and never a revoked one again', () => {
    const h = host();
    const deps = { clock: h.clock, config: { stateDir: h.stateDir }, audit: { append() {} } };
    const other = createDevices({ ...deps, verifier: h.verifier });
    other.authorizeDesktop('second-key', 'Laptop');
    expect(h.devices.get('second-key')?.role).toBe('desktop');
    h.devices.revoke('second-key');
    expect(() => other.authorizeDesktop('second-key', 'Laptop')).toThrow('revoked');
    void other.dispose?.();
  });

  it('acks only the latest test push', async () => {
    const h = host();
    const { deviceId } = await h.activePhone();
    h.devices.noteTestPush?.(deviceId, 'old');
    h.devices.noteTestPush?.(deviceId, 'new');
    expect(h.devices.ackTestPush?.(deviceId, 'old')).toBe(false);
    expect(h.devices.get(deviceId)?.lastTestPushAckAt).toBeNull();
    expect(h.devices.ackTestPush?.(deviceId, 'new')).toBe(true);
  });
});

describe('phone answers with a real assertion', () => {
  it('refuses a read without a UV session, a verdict without UV and an eleventh destructive answer', async () => {
    const h = host();
    const phone = await h.activePhone();
    const call = h.session(phone.deviceId);
    await expect(call('digest.list', { since: 0 })).rejects.toThrow('forbidden');
    expect(await call('auth.uv', await h.uv(phone.key, { uv: false }))).toEqual(
      refused('bad_signature')
    );
    // `call` keeps one session, as one connection does.
    expect(await call('auth.uv', await h.uv(phone.key))).toMatchObject({ success: true });
    expect(await call('digest.list', { since: 0 })).toMatchObject({ success: true });

    const id = await h.publish();
    const send = async (binding: VerdictBinding, options = {}) =>
      call('escalations.answer', {
        binding,
        proof: phone.key.sign(await verdictChallenge(binding), options),
      });
    expect(await send(h.bind(phone.deviceId, id), { uv: false })).toEqual(refused('bad_signature'));

    const destructive = h.runtime.escalations
      .list()
      .find((e) => e.id === id)!
      .choices.find((c) => c.destructive)!.id;
    for (let i = 0; i < 10; i += 1) {
      const each = await h.publish(permissionInput(`d${i}`));
      expect(await send(h.bind(phone.deviceId, each, destructive))).toMatchObject({
        success: true,
      });
    }
    const eleventh = await h.publish(permissionInput('d10'));
    expect(await send(h.bind(phone.deviceId, eleventh, destructive))).toEqual(
      refused('rate_limited')
    );
  });

  it('a token without an assertion cannot read beyond counts, answer or pause', async () => {
    const h = host();
    const phone = await h.activePhone();
    const call = h.session(phone.deviceId);
    for (const path of ['escalations.open', 'digest.list', 'devices.list', 'proposals.list']) {
      await expect(call(path, {})).rejects.toThrow('forbidden');
    }
    const id = await h.publish();
    await expect(
      call('escalations.answer', { binding: h.bind(phone.deviceId, id), proof: null })
    ).rejects.toThrow('forbidden');
    expect(await call('factory.pause', { reason: 'stop' })).toEqual(refused('bad_signature'));
    expect(h.heartbeat.current().paused).toBe(false);
  });

  /** A session that already passed `auth.uv`. */
  const verified = async (h: Host, key = createVirtualAuthenticator(RP_ID)) => {
    const phone = await h.activePhone('code', key);
    const call = h.session(phone.deviceId);
    expect(await call('auth.uv', await h.uv(key))).toMatchObject({ success: true });
    const send = async (binding: VerdictBinding, options = {}, signed = binding) =>
      call('escalations.answer', {
        binding,
        proof: key.sign(await verdictChallenge(signed), options),
      });
    return { ...phone, send };
  };

  it('refuses a reused, foreign or expired nonce, a wrong challenge and an unknown choice', async () => {
    const h = host();
    const phone = await verified(h);
    const [id, second] = [await h.publish(), await h.publish(permissionInput('t2'))];
    const binding = h.bind(phone.deviceId, id);

    const other = h.bind(phone.deviceId, second);
    expect(await phone.send({ ...binding, nonce: other.nonce })).toEqual(refused('nonce_used'));
    expect(await phone.send(binding, {}, other)).toEqual(refused('bad_signature'));
    expect(await phone.send({ ...binding, choiceId: 'merge' })).toEqual(refused('unknown_choice'));

    // Past the nonce's own expiry, while the request itself is still open.
    await h.clock.advanceBy(5 * MINUTE);
    expect(h.runtime.escalations.list().find((e) => e.id === id)?.state).toBe('open');
    expect(await phone.send(binding)).toEqual(refused('expired'));

    const fresh = h.bind(phone.deviceId, id);
    expect(await phone.send(fresh)).toMatchObject({ success: true });
    expect(await phone.send(fresh)).toEqual(refused('already_answered'));
    expect(h.runtime.escalations.list().find((e) => e.id === second)?.state).toBe('open');
    const verdicts = h.audit().filter((entry) => entry.type === 'verdict');
    expect(verdicts).toMatchObject([
      { deviceId: phone.deviceId, requestId: id, bindingHash: fresh.bindingHash },
    ]);
  });

  it('records backupEligible and backupState and accepts signCount 0 on both sides only once per nonce', async () => {
    const h = host();
    const synced = createVirtualAuthenticator(RP_ID, { backupEligible: true, backupState: true });
    const phone = await verified(h, synced);
    expect(h.devices.get(phone.deviceId)?.credential).toMatchObject({
      backupEligible: true,
      backupState: true,
      signCount: 0,
    });
    const binding = h.bind(phone.deviceId, await h.publish());
    expect(await phone.send(binding)).toMatchObject({ success: true });
    expect(await phone.send(binding)).toMatchObject({ success: false });
  });

  it('refuses a counter that did not go up once either side counts', async () => {
    const h = host();
    const phone = await verified(h);
    const bind = async (n: number) =>
      h.bind(phone.deviceId, await h.publish(permissionInput(`c${n}`)));
    expect(await phone.send(await bind(1), { signCount: 5 })).toMatchObject({ success: true });
    for (const signCount of [4, 5, 0]) {
      expect(await phone.send(await bind(signCount), { signCount })).toEqual(
        refused('bad_signature')
      );
    }
    expect(await phone.send(await bind(6), { signCount: 6 })).toMatchObject({ success: true });
  });

  it('lets the desktop accept only the verdict its pinned key signed for the request it published', async () => {
    const h = host();
    const phone = await verified(h);
    const id = await h.publish();
    expect(await phone.send(h.bind(phone.deviceId, id))).toMatchObject({ success: true });
    const [verdict] = h.runtime.escalations.verdicts(h.mac.id);
    const published = h.runtime.escalations.list().find((e) => e.id === id)!;
    const { credential } = h.devices.get(phone.deviceId)!;
    if (credential.type !== 'webauthn') throw new Error('expected a passkey');
    const pinned = { deviceId: phone.deviceId, credential };
    const input = { verdict: verdict!, published, pinned, rpId: RP_ID };
    expect(await verifyPhoneVerdict(input)).toBe(true);

    const stranger = createVirtualAuthenticator(RP_ID);
    const publicKeyCose = Buffer.from(stranger.publicKeyCose).toString('base64url');
    const { binding } = verdict!;
    for (const bad of [
      { published: { ...published, revision: published.revision + 1 } },
      { published: { ...published, bindingHash: '0'.repeat(64) } },
      { published: { ...published, id: 'other' } },
      { pinned: { deviceId: 'other', credential } },
      { pinned: { ...pinned, credential: { ...credential, publicKeyCose } } },
      { verdict: { ...verdict!, choiceId: 'deny' } },
      { verdict: { ...verdict!, choiceId: 'deny', binding: { ...binding!, choiceId: 'deny' } } },
      { verdict: { ...verdict!, proof: null } },
      { rpId: 'evil.test' },
    ]) {
      expect(await verifyPhoneVerdict({ ...input, ...bad })).toBe(false);
    }
  });
});

describe('configuration changes', () => {
  it('audits who changed what, with a hash of the new value', async () => {
    const h = host();
    const caps = h.delivery.hostCaps();
    await h.session(h.mac.id, 'desktop')('hostCaps.set', caps);
    expect(h.audit().filter((entry) => entry.type === 'configure')).toMatchObject([
      {
        deviceId: h.mac.id,
        detail: 'hostCaps.set',
        bindingHash: await sha256Hex(canonicalJson(caps)),
      },
    ]);
  });
});
