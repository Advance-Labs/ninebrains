/**
 * The lifecycle rules of §3.1/§3.4, run against any composed runtime. E-01 and N-04 pass their real
 * stores as `parts` and must pass this unchanged.
 */
import { ManualClock } from '@emdash/shared/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createFactoryController,
  createInMemoryFactoryRuntime,
  ESCALATION_KINDS,
  isAllowed,
  mayPush,
  sha256Hex,
  toBase64Url,
  verdictChallenge,
  type Device,
  type EscalationInput,
  type FactoryParts,
  type FactoryRuntime,
  type FactorySession,
  type VerdictBinding,
  type VerdictProof,
} from '../api';

export interface FactoryRulesOptions {
  parts?: Partial<FactoryParts>;
  /** A phone assertion the verifier in use accepts for `challenge`. Defaults to the fake's. */
  sign?: (challenge: Uint8Array, device: Device) => Promise<VerdictProof>;
}

const fakeSign = async (challenge: Uint8Array): Promise<VerdictProof> => ({
  authenticatorData: 'a',
  clientDataJSON: 'c',
  signature: toBase64Url(challenge),
});

export function permissionInput(toolCallId = 't1', command = 'ls'): EscalationInput {
  return {
    kind: 'permission',
    title: 'Run a command',
    body: '',
    untrustedText: null,
    subject: { projectId: 'p', taskId: 'task-1', jobId: null, conversationId: 'c1', url: null },
    bound: {
      type: 'tool',
      provider: 'claude',
      toolName: 'Bash',
      toolCallId,
      inputJson: JSON.stringify({ command }),
      sessionEpoch: 'e1',
    },
    recommended: 'nope',
    dedupeKey: `permission:session:c1:${toolCallId}`,
  };
}

const questionInput = (): EscalationInput => ({
  ...permissionInput(),
  kind: 'question',
  bound: { type: 'subject', key: 'session:c1' },
  dedupeKey: 'question:session:c1',
});

export function describeFactoryRules(options: FactoryRulesOptions = {}): void {
  const sign = options.sign ?? fakeSign;

  describe('factory rules', () => {
    let clock: ManualClock;
    let runtime: FactoryRuntime;
    let desktop: Device;
    let phone: Device;
    let phoneToken: string;

    const minutes = (n: number) => clock.advanceBy(n * 60_000);
    // One tick at the end instead of one per 30 s: a real store reads and writes on every tick, and
    // two days of them take seconds on a busy machine. Stops the runtime's timers for good.
    const jumpMinutes = async (n: number) => {
      clock.clear();
      await minutes(n);
      runtime.tick();
    };
    const registration = async (code: string) => ({
      codeHash: await sha256Hex(code),
      attestation: { attestationObject: 'credential', clientDataJSON: 'c' },
      mac: 'mac',
      label: 'iPhone',
    });

    beforeEach(async () => {
      clock = new ManualClock(1_000_000);
      runtime = createInMemoryFactoryRuntime({ clock, parts: options.parts });
      desktop = runtime.devices.authorizeDesktop('public-key', 'Mac');
      runtime.escalations.noteEpoch(desktop.id, 'e1');
      runtime.devices.createPairing(await sha256Hex('code'));
      const registered = await runtime.devices.register(await registration('code'));
      if (!registered.success) throw new Error(registered.error.type);
      phoneToken = registered.data.token;
      runtime.devices.activate(registered.data.deviceId);
      phone = runtime.devices.get(registered.data.deviceId)!;
    });

    const publish = async (input: EscalationInput = permissionInput()) => {
      const result = await runtime.escalations.publish(
        { role: 'desktop', deviceId: desktop.id },
        input
      );
      if (!result.success) throw new Error(result.error.type);
      return result.data;
    };
    const get = (id: string) => runtime.escalations.list().find((e) => e.id === id)!;
    const bind = (id: string, choiceId = 'allow-once'): VerdictBinding => {
      const opened = runtime.escalations.open(phone.id, id);
      if (!opened.success) throw new Error(opened.error.type);
      const { escalation, nonce } = opened.data;
      return {
        requestId: id,
        choiceId,
        bindingHash: escalation.bindingHash,
        revision: escalation.revision,
        deviceId: phone.id,
        expiresAt: nonce.expiresAt,
        nonce: nonce.nonce,
      };
    };
    const answer = async (binding: VerdictBinding, proof?: VerdictProof) =>
      runtime.escalations.answer(
        { role: 'phone', deviceId: phone.id },
        { binding, proof: proof ?? (await sign(await verdictChallenge(binding), phone)) },
        (p, challenge) => runtime.verifier.assertion(phone, p, challenge)
      );
    const refusedAs = async (binding: VerdictBinding, type: string, proof?: VerdictProof) =>
      expect(await answer(binding, proof)).toEqual({ success: false, error: { type } });

    it('copies the kind table choices plus `later`, and drops an unknown recommendation', async () => {
      const { id } = await publish();
      expect(get(id).choices.map((c) => c.id)).toEqual(['allow-once', 'deny', 'later']);
      expect(get(id)).toMatchObject({ recommended: null, urgency: 'normal' });
      expect(mayPush(get(id))).toBe(true);
      expect(get(id).expiresAt).toBe(get(id).createdAt + 10 * 60_000);
    });

    it('takes one answer', async () => {
      const { id } = await publish();
      const first = bind(id);
      const second = bind(id, 'deny');
      expect((await answer(first)).success).toBe(true);
      await refusedAs(second, 'already_answered');
      expect(get(id).answer?.choiceId).toBe('allow-once');
    });

    it('takes one of two racing answers', async () => {
      const { id } = await publish();
      const results = await Promise.all([answer(bind(id)), answer(bind(id, 'deny'))]);
      expect(results.filter((r) => r.success)).toHaveLength(1);
    });

    it('refuses an answer to an expired request', async () => {
      const { id } = await publish();
      const binding = bind(id);
      await minutes(10);
      await refusedAs(binding, 'expired');
      expect(get(id).state).toBe('expired');
    });

    it("refuses an answer after the nonce's expiry while the request is still open", async () => {
      const { id } = await publish(questionInput());
      const binding = bind(id, 'later');
      expect(binding.expiresAt).toBe(clock.now() + 5 * 60_000);
      await minutes(5);
      expect(get(id).state).toBe('open');
      await refusedAs(binding, 'expired');
    });

    it('refuses a forged proof, a reused nonce and an unknown nonce', async () => {
      const { id } = await publish();
      const binding = bind(id, 'later');
      await refusedAs(binding, 'bad_signature', await fakeSign(new Uint8Array(1)));
      expect((await answer(binding)).success).toBe(true);
      await refusedAs(binding, 'nonce_used');
      await refusedAs({ ...bind(id), nonce: 'x'.repeat(22) }, 'nonce_used');
    });

    it('refuses a stale binding and bumps the revision when the bound payload changes', async () => {
      const { id } = await publish();
      const binding = bind(id);
      expect(await publish(permissionInput('t1', 'rm -rf /'))).toEqual({
        id,
        deduped: true,
        revision: 1,
      });
      await refusedAs(binding, 'stale_binding');
      expect((await answer(bind(id))).success).toBe(true);
    });

    it('reopens an answered request whose bound payload changes', async () => {
      const { id } = await publish();
      await answer(bind(id));
      await publish(permissionInput('t1', 'other'));
      expect(get(id)).toMatchObject({ state: 'open', answer: null, revision: 1 });
      expect(runtime.escalations.verdicts(desktop.id)).toEqual([]);
    });

    it('dedupes on the key, keeping id, creation and expiry', async () => {
      const { id } = await publish();
      const { createdAt, expiresAt } = get(id);
      await minutes(1);
      expect(await publish()).toEqual({ id, deduped: true, revision: 0 });
      expect(get(id)).toMatchObject({ createdAt, expiresAt });
    });

    it('does not collide kinds on one session, or two permissions', async () => {
      const a = await publish(permissionInput('t1'));
      const b = await publish(permissionInput('t2'));
      const c = await publish(questionInput());
      expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    });

    it.each([
      ['a stall kind', { kind: 'stall' }],
      ['a budget kind', { kind: 'budget' }],
      ['producer choices', { choices: [] }],
      ['an escalate flag', { escalate: true }],
      ['a key without its kind', { dedupeKey: 'job:1' }],
    ])('refuses %s', async (_name, extra) => {
      const result = await runtime.escalations.publish(
        { role: 'desktop', deviceId: desktop.id },
        { ...permissionInput(), ...extra }
      );
      expect(result).toEqual({ success: false, error: { type: 'invalid_input' } });
    });

    it('refuses the wrong producer kind', async () => {
      for (const role of ['monitor', 'host'] as const) {
        expect(
          await runtime.escalations.publish({ role, deviceId: null }, permissionInput())
        ).toEqual({ success: false, error: { type: 'forbidden_kind' } });
      }
    });

    it('refuses a choice outside the request or the role', async () => {
      // No table row has a desktop-only choice today; the role column is still enforced.
      const rule = ESCALATION_KINDS.permission;
      const original = rule.choices;
      rule.choices = [
        ...original,
        { id: 'desk', label: 'Desk', destructive: false, roles: ['desktop'] },
      ];
      try {
        const { id } = await publish();
        await refusedAs(bind(id, 'desk'), 'choice_forbidden_for_role');
        await refusedAs(bind(id, 'merge'), 'unknown_choice');
      } finally {
        rule.choices = original;
      }
    });

    it('limits destructive phone answers per hour', async () => {
      for (let i = 0; i < 10; i++) {
        const { id } = await publish(permissionInput(`t${i}`));
        expect((await answer(bind(id))).success).toBe(true);
      }
      const { id } = await publish(permissionInput('t10'));
      await refusedAs(bind(id), 'rate_limited');
      expect((await answer(bind(id, 'deny'))).success).toBe(true);
    });

    it('`later` stops pushes, keeps the request open and survives a republish', async () => {
      const { id } = await publish();
      await answer(bind(id, 'later'));
      expect(get(id)).toMatchObject({ state: 'open', urgency: 'digest', answer: null });
      expect(mayPush(get(id))).toBe(false);
      await publish();
      expect(mayPush(get(id))).toBe(false);
    });

    it('retracts, and only for the publisher', async () => {
      const { id } = await publish();
      const binding = bind(id);
      expect(runtime.escalations.retract('someone-else', id, 'resolved')).toEqual({
        success: false,
        error: { type: 'not_producer' },
      });
      expect(runtime.escalations.retract(desktop.id, id, 'resolved').success).toBe(true);
      expect(get(id)).toMatchObject({ state: 'retracted', retractReason: 'resolved' });
      await refusedAs(binding, 'already_answered');
    });

    it('settles once, only for the publisher', async () => {
      const { id } = await publish();
      expect(runtime.escalations.settle(desktop.id, id, 'applied')).toMatchObject({
        error: { type: 'not_settleable' },
      });
      await answer(bind(id));
      expect(runtime.escalations.settle('someone-else', id, 'applied')).toMatchObject({
        error: { type: 'not_producer' },
      });
      expect(runtime.escalations.settle(desktop.id, id, 'applied').success).toBe(true);
      expect(runtime.escalations.settle(desktop.id, id, 'stale').success).toBe(true);
      expect(get(id).state).toBe('applied');
      expect(runtime.escalations.verdicts(desktop.id)).toEqual([]);
    });

    it('never turns an expired, unanswered request into applied or stale', async () => {
      const { id } = await publish();
      await minutes(10);
      for (const outcome of ['applied', 'stale'] as const) {
        expect(runtime.escalations.settle(desktop.id, id, outcome)).toMatchObject({
          error: { type: 'not_settleable' },
        });
      }
      expect(get(id).state).toBe('expired');
      expect(runtime.escalations.settle(desktop.id, id, 'expired').success).toBe(true);
    });

    it('replays answered and expired-unsettled verdicts to each new subscriber', async () => {
      const a = await publish(permissionInput('t1'));
      const b = await publish(permissionInput('t2'));
      await answer(bind(a.id));
      await minutes(10);
      for (let subscribe = 0; subscribe < 2; subscribe++) {
        expect(runtime.escalations.verdicts(desktop.id)).toEqual([
          expect.objectContaining({ id: a.id, choiceId: 'allow-once', expired: false }),
          expect.objectContaining({ id: b.id, choiceId: null, expired: true }),
        ]);
      }
    });

    it('retracts what a new epoch does not republish within the grace', async () => {
      const kept = await publish(permissionInput('t1'));
      const gone = await publish(permissionInput('t2'));
      runtime.escalations.noteEpoch(desktop.id, 'e2');
      await publish(permissionInput('t1'));
      await minutes(1);
      expect(get(gone.id).state).toBe('open');
      await minutes(1);
      expect(get(gone.id)).toMatchObject({ state: 'retracted', retractReason: 'producer_gone' });
      expect(get(kept.id).state).toBe('open');
    });

    it('retracts an answered request never settled, 24 h after expiry', async () => {
      const { id } = await publish();
      await answer(bind(id));
      await jumpMinutes(10 + 24 * 60 - 1);
      expect(get(id).state).toBe('answered');
      await minutes(1);
      expect(get(id)).toMatchObject({ state: 'retracted', retractReason: 'producer_gone' });
      expect((await publish()).deduped).toBe(false);
    });

    it('drops an expired draft with a digest line', async () => {
      const result = await runtime.escalations.publish(
        { role: 'monitor', deviceId: null },
        {
          ...permissionInput(),
          kind: 'draft',
          untrustedText: 'the question',
          bound: {
            type: 'draft',
            eventId: 'ev-1',
            target: { source: 'github', container: 'o/r', thread: '1' },
            text: 'reply',
          },
          dedupeKey: 'draft:thread:github:o/r:1',
        }
      );
      if (!result.success) throw new Error(result.error.type);
      expect(mayPush(get(result.data.id))).toBe(false);
      await jumpMinutes(48 * 60);
      expect(get(result.data.id).state).toBe('expired');
      expect(runtime.fleet.digest(0)).toEqual([
        expect.objectContaining({
          kind: 'draft',
          subjectKey: 'thread:github:o/r:1',
          quote: 'the question',
        }),
      ]);
    });

    it('expires everything open after a rollback', async () => {
      const a = await publish(permissionInput('t1'));
      const b = await publish(permissionInput('t2'));
      await answer(bind(a.id));
      runtime.escalations.expireAllOpen();
      expect([get(a.id).state, get(b.id).state]).toEqual(['expired', 'expired']);
    });

    it('refuses a phone read without a UV session', () => {
      const session: FactorySession = {
        role: 'phone',
        deviceId: phone.id,
        connNonce: 'n',
        uvUntil: 0,
      };
      for (const path of ['escalations.list.value', 'fleet.rows.value', 'digest.list']) {
        expect(isAllowed(runtime, session, path)).toBe(false);
      }
      expect(isAllowed(runtime, session, 'fleet.counts.value')).toBe(true);
      expect(isAllowed(runtime, session, 'heartbeat.value')).toBe(true);
      session.uvUntil = clock.now() + 1;
      expect(isAllowed(runtime, session, 'fleet.rows.value')).toBe(true);
      expect(isAllowed(runtime, session, 'escalations.publish')).toBe(false);
      expect(isAllowed(runtime, session, 'files.read')).toBe(false);
    });

    it('refuses a code in place of its hash, and a second registration for one hash', async () => {
      runtime.devices.createPairing(await sha256Hex('again'));
      const input = await registration('again');
      const code = toBase64Url(new Uint8Array(32));
      expect(await runtime.devices.register({ ...input, codeHash: code })).toMatchObject({
        error: { type: 'invalid_input' },
      });
      const first = await runtime.devices.register(input);
      expect(await runtime.devices.register(input)).toMatchObject({
        error: { type: 'pairing_voided' },
      });
      if (!first.success) throw new Error(first.error.type);
      expect(runtime.devices.get(first.data.deviceId)?.revokedAt).not.toBeNull();
      expect(runtime.devices.pending()).toEqual([]);
    });

    it("refuses an unactivated device's token, and a revoked one", async () => {
      runtime.devices.createPairing(await sha256Hex('inert'));
      const result = await runtime.devices.register(await registration('inert'));
      if (!result.success) throw new Error(result.error.type);
      expect(await runtime.devices.authenticatePhone(result.data.token)).toBeNull();
      expect(await runtime.devices.authenticatePhone(phoneToken)).not.toBeNull();
      runtime.devices.revoke(phone.id);
      expect(await runtime.devices.authenticatePhone(phoneToken)).toBeNull();
    });

    it('refuses a push endpoint off the allowlist', () => {
      const sub = { p256dh: 'p', auth: 'a' };
      const set = (endpoint: string) =>
        runtime.devices.setPushSubscription(phone.id, { ...sub, endpoint });
      expect(set('https://web.push.apple.com/x').success).toBe(true);
      for (const endpoint of [
        'http://web.push.apple.com/x',
        'https://169.254.169.254/x',
        'https://push.apple.com.evil.test/x',
      ]) {
        expect(set(endpoint)).toMatchObject({ error: { type: 'endpoint_forbidden' } });
      }
    });

    it('takes the Pause record with a fleet publish and re-derives the group itself', async () => {
      const { id } = await publish();
      const controller = createFactoryController(runtime, {
        role: 'desktop',
        deviceId: desktop.id,
        connNonce: 'n',
        uvUntil: 0,
      });
      const row = {
        id: 'task-1',
        name: 'Task',
        activity: '',
        group: 'done',
        signal: 'live',
        sinceMs: 0,
        signals: {
          job: null,
          agent: { status: 'working', notificationType: null, seen: false },
          landing: null,
          stall: null,
        },
        pr: null,
        diff: null,
        tier: null,
        escalationIds: [],
        sourceDeviceId: 'x',
        receivedAt: null,
      };
      const pause = { paused: true, reason: 'x', at: 1, source: 'user' };
      expect(
        await controller.call('fleet.publish', { rows: [row], idleMs: 1_000, pause })
      ).toMatchObject({ success: true });
      expect(runtime.fleet.rows()).toEqual([
        expect.objectContaining({ group: 'needs_you', escalationIds: [id], signal: 'live' }),
      ]);
      expect(runtime.fleet.desktopActiveAt()).toBe(clock.now() - 1_000);
      await minutes(2);
      expect(runtime.fleet.rows()[0]).toMatchObject({ signal: 'no_signal' });
    });
  });
}
