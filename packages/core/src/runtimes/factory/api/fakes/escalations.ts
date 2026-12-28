/** In-memory escalation store: the lifecycle rules of §3.1. E-01 keeps the same ones in SQLite. */
import { createEmitter } from '@emdash/shared';
import { err, ok } from '@emdash/shared';
import { canonicalJson, randomToken } from '../canonical';
import type { FactoryError } from '../contract';
import { NONCE_TTL_MS, type Nonce } from '../devices';
import {
  bindingHash,
  ESCALATION_KINDS,
  escalationInputSchema,
  LATER_CHOICE,
  verdictChallenge,
  type Escalation,
  type VerdictBinding,
} from '../escalations';
import type { DigestItem } from '../events';
import { MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR } from '../monitor';
import type { FactoryResult, EscalationService, ServiceDeps } from '../services';

export const EPOCH_REPUBLISH_MS = 2 * 60_000;
export const PRODUCER_GONE_AFTER_EXPIRY_MS = 24 * 3_600_000;
const CLOSED_KEPT = 50;

export interface EscalationDeps extends ServiceDeps {
  onDigest(item: Omit<DigestItem, 'id' | 'at'>): void;
}

interface Record_ {
  escalation: Escalation;
  /** The binding the accepted answer signed. */
  binding: VerdictBinding | null;
  /** Desktop epoch of the last publish. */
  epoch: string | null;
}

const fail = (type: FactoryError) => err({ type });

export function createInMemoryEscalations({
  clock,
  audit,
  onDigest,
}: EscalationDeps): EscalationService {
  const records = new Map<string, Record_>();
  const nonces = new Map<string, Nonce>();
  const epochs = new Map<string, { epoch: string; since: number }>();
  const destructiveAnswers: number[] = [];
  const changes = createEmitter<void>();
  const changed = () => changes.emit();

  const retractAs = (record: Record_, reason: Escalation['retractReason']) => {
    record.escalation = { ...record.escalation, state: 'retracted', retractReason: reason };
  };

  const expire = (record: Record_) => {
    const e = record.escalation;
    const rule = ESCALATION_KINDS[e.kind];
    if (rule.onExpiry === 'defer') {
      // The alarm stays visible, quieter, until the check recovers.
      record.escalation = { ...e, urgency: 'digest', expiresAt: clock.now() + rule.ttlMs };
      return;
    }
    record.escalation = { ...e, state: 'expired' };
    if (rule.onExpiry === 'expire') {
      record.escalation.settledAt = clock.now();
      onDigest({
        source: e.bound.type === 'draft' ? e.bound.target.source : 'factory',
        kind: 'draft',
        subjectKey: e.dedupeKey.slice(e.kind.length + 1),
        count: 1,
        title: e.title,
        summary: 'Draft expired without an answer and was dropped.',
        quote: e.untrustedText?.slice(0, 600) ?? null,
        url: e.subject.url,
        escalationId: e.id,
        eventId: e.bound.type === 'draft' ? e.bound.eventId : null,
      });
    }
  };

  const sweep = () => {
    const now = clock.now();
    let touched = false;
    for (const record of records.values()) {
      const e = record.escalation;
      if (e.state === 'answered' && now >= e.expiresAt + PRODUCER_GONE_AFTER_EXPIRY_MS) {
        retractAs(record, 'producer_gone');
      } else if (e.state === 'open') {
        const epoch = e.producerDeviceId ? epochs.get(e.producerDeviceId) : undefined;
        if (now >= e.expiresAt) expire(record);
        else if (epoch && epoch.epoch !== record.epoch && now >= epoch.since + EPOCH_REPUBLISH_MS) {
          retractAs(record, 'producer_gone');
        } else continue;
      } else continue;
      touched = true;
    }
    if (touched) changed();
  };

  const live = (dedupeKey: string) =>
    [...records.values()].find(
      (r) =>
        r.escalation.dedupeKey === dedupeKey &&
        (r.escalation.state === 'open' || r.escalation.state === 'answered')
    );

  const owned = (producerDeviceId: string | null, id: string): FactoryResult<Record_> => {
    sweep();
    const record = records.get(id);
    if (!record) return fail('not_found');
    if (record.escalation.producerDeviceId !== producerDeviceId) return fail('not_producer');
    return ok(record);
  };

  const refusal = (e: Escalation): FactoryError | null => {
    if (e.state === 'expired') return 'expired';
    if (e.state !== 'open') return 'already_answered';
    return clock.now() >= e.expiresAt ? 'expired' : null;
  };

  return {
    async publish(producer, raw) {
      const parsed = escalationInputSchema.safeParse(raw);
      if (!parsed.success) return fail('invalid_input');
      const input = parsed.data;
      const rule = ESCALATION_KINDS[input.kind];
      if (rule.producer !== producer.role) return fail('forbidden_kind');
      if (input.bound.type !== rule.boundType || !input.dedupeKey.startsWith(`${input.kind}:`)) {
        return fail('invalid_input');
      }
      const hash = await bindingHash(input.bound);
      sweep();

      const choices = [...rule.choices, LATER_CHOICE];
      const recommended = choices.some((c) => c.id === input.recommended)
        ? input.recommended
        : null;
      const epoch = producer.deviceId ? (epochs.get(producer.deviceId)?.epoch ?? null) : null;
      const existing = live(input.dedupeKey);
      if (existing) {
        const previous = existing.escalation;
        if (previous.producerDeviceId !== producer.deviceId) return fail('not_producer');
        const boundChanged = previous.bindingHash !== hash;
        existing.epoch = epoch;
        existing.escalation = {
          ...previous,
          ...input,
          recommended,
          bindingHash: hash,
          revision: previous.revision + (boundChanged ? 1 : 0),
          // A `later` survives a republish of the same thing.
          urgency: boundChanged || previous.urgency !== 'digest' ? rule.urgency : 'digest',
          ...(boundChanged ? { state: 'open' as const, answer: null } : {}),
        };
        if (boundChanged) {
          for (const [key, nonce] of nonces)
            if (nonce.requestId === previous.id) nonces.delete(key);
          if (previous.state === 'answered') {
            existing.binding = null;
            audit.append({
              at: clock.now(),
              type: 'settle',
              deviceId: previous.answer?.deviceId ?? null,
              requestId: previous.id,
              bindingHash: previous.bindingHash,
              detail: 'stale: bound changed',
            });
          }
        }
        changed();
        return ok({ id: previous.id, deduped: true, revision: existing.escalation.revision });
      }

      const now = clock.now();
      const id = randomToken(16);
      records.set(id, {
        binding: null,
        epoch,
        escalation: {
          ...input,
          recommended,
          id,
          producer: producer.role,
          producerDeviceId: producer.deviceId,
          urgency: rule.urgency,
          choices,
          bindingHash: hash,
          revision: 0,
          createdAt: now,
          expiresAt: now + rule.ttlMs,
          state: 'open',
          answer: null,
          settledAt: null,
          retractReason: null,
        },
      });
      changed();
      return ok({ id, deduped: false, revision: 0 });
    },

    open(deviceId, id) {
      sweep();
      const e = records.get(id)?.escalation;
      if (!e) return fail('not_found');
      const refused = refusal(e);
      if (refused) return fail(refused);
      const nonce: Nonce = {
        nonce: randomToken(),
        deviceId,
        requestId: id,
        expiresAt: Math.min(clock.now() + NONCE_TTL_MS, e.expiresAt),
        usedAt: null,
      };
      nonces.set(nonce.nonce, nonce);
      return ok({ escalation: e, nonce: { nonce: nonce.nonce, expiresAt: nonce.expiresAt } });
    },

    async answer(by, { binding, proof }, check) {
      sweep();
      const record = records.get(binding.requestId);
      if (!record) return fail('not_found');

      const validate = (): FactoryError | null => {
        const e = record.escalation;
        const refused = refusal(e);
        if (refused) return refused;
        const choice = e.choices.find((c) => c.id === binding.choiceId);
        if (!choice) return 'unknown_choice';
        if (!choice.roles.includes(by.role)) return 'choice_forbidden_for_role';
        if (binding.bindingHash !== e.bindingHash || binding.revision !== e.revision) {
          return 'stale_binding';
        }
        if (binding.deviceId !== by.deviceId) return 'bad_signature';
        if (by.role === 'desktop') return null; // the connection's hello signature covers it
        const nonce = nonces.get(binding.nonce);
        if (!nonce || nonce.deviceId !== by.deviceId || nonce.requestId !== e.id || nonce.usedAt) {
          return 'nonce_used';
        }
        if (clock.now() >= nonce.expiresAt) return 'expired';
        if (binding.expiresAt !== nonce.expiresAt) return 'stale_binding';
        const hourAgo = clock.now() - 3_600_000;
        const recent = destructiveAnswers.filter((at) => at > hourAgo).length;
        return choice.destructive && recent >= MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR
          ? 'rate_limited'
          : null;
      };

      const early = validate();
      if (early) return fail(early);
      if (by.role === 'phone') {
        if (!proof || !(await check(proof, await verdictChallenge(binding)))) {
          return fail('bad_signature');
        }
        // The check awaited: a racing answer or a republish may have won.
        const late = validate();
        if (late) return fail(late);
      }

      const e = record.escalation;
      const now = clock.now();
      if (by.role === 'phone') {
        nonces.get(binding.nonce)!.usedAt = now;
        if (e.choices.find((c) => c.id === binding.choiceId)!.destructive) {
          destructiveAnswers.push(now);
        }
      }
      if (binding.choiceId === LATER_CHOICE.id) {
        record.escalation = { ...e, urgency: 'digest' };
      } else {
        record.binding = binding;
        record.escalation = {
          ...e,
          state: 'answered',
          answer: {
            choiceId: binding.choiceId,
            deviceId: by.deviceId,
            role: by.role,
            at: now,
            proof: by.role === 'phone' ? proof : null,
          },
        };
      }
      audit.append({
        at: now,
        type: 'verdict',
        deviceId: by.deviceId,
        requestId: e.id,
        bindingHash: e.bindingHash,
        detail: canonicalJson({ choiceId: binding.choiceId }),
      });
      changed();
      return ok(record.escalation);
    },

    list() {
      sweep();
      const all = [...records.values()].map((r) => r.escalation);
      const live = all.filter((e) => e.state === 'open' || e.state === 'answered');
      const closed = all.filter((e) => e.state !== 'open' && e.state !== 'answered');
      return [...live, ...closed.slice(-CLOSED_KEPT)];
    },

    verdicts(producerDeviceId) {
      sweep();
      return [...records.values()]
        .filter(
          ({ escalation: e }) =>
            e.producerDeviceId === producerDeviceId &&
            (e.state === 'answered' || (e.state === 'expired' && e.settledAt === null))
        )
        .map(({ escalation: e, binding }) => ({
          id: e.id,
          choiceId: e.answer?.choiceId ?? null,
          expired: e.state === 'expired',
          proof: e.answer?.proof ?? null,
          binding,
        }));
    },

    settle(producerDeviceId, id, outcome) {
      const found = owned(producerDeviceId, id);
      if (!found.success) return found;
      const e = found.data.escalation;
      if (e.settledAt !== null) return ok(); // idempotent
      // Never answered: it can only be acknowledged as expired.
      if (e.state === 'expired' && outcome !== 'expired') return fail('not_settleable');
      if (e.state === 'open') return fail('not_settleable');
      if (e.state === 'retracted') return ok();
      found.data.escalation = { ...e, state: outcome, settledAt: clock.now() };
      audit.append({
        at: clock.now(),
        type: 'settle',
        deviceId: producerDeviceId,
        requestId: id,
        bindingHash: e.bindingHash,
        detail: outcome,
      });
      changed();
      return ok();
    },

    retract(producerDeviceId, id, reason) {
      const found = owned(producerDeviceId, id);
      if (!found.success) return found;
      const { state } = found.data.escalation;
      if (state !== 'open' && state !== 'answered') return ok();
      retractAs(found.data, reason);
      changed();
      return ok();
    },

    noteEpoch(deviceId, epoch) {
      if (epochs.get(deviceId)?.epoch === epoch) return;
      epochs.set(deviceId, { epoch, since: clock.now() });
    },

    sweep,

    expireAllOpen() {
      for (const record of records.values()) {
        const { state } = record.escalation;
        if (state === 'open' || state === 'answered') {
          record.escalation = { ...record.escalation, state: 'expired' };
        }
      }
      nonces.clear();
      changed();
    },

    onChange: (listener) => changes.subscribe(listener),
  };
}
