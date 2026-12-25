/** The lifecycle rules of §3.1, over an {@link EscalationStore}: in memory (fake) or SQLite (host). */
import { createEmitter } from '@emdash/shared';
import { err, ok } from '@emdash/shared';
import { canonicalJson, randomToken } from './canonical';
import type { FactoryError } from './contract';
import { NONCE_TTL_MS, type Nonce } from './devices';
import {
  bindingHash,
  ESCALATION_KINDS,
  escalationInputSchema,
  LATER_CHOICE,
  verdictChallenge,
  type Escalation,
  type VerdictBinding,
} from './escalations';
import type { DigestItem } from './events';
import { escalationStates } from './fleet';
import { MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR } from './monitor';
import type { FactoryResult, EscalationService, ServiceDeps } from './services';

export const EPOCH_REPUBLISH_MS = 2 * 60_000;
export const PRODUCER_GONE_AFTER_EXPIRY_MS = 24 * 3_600_000;
const CLOSED_KEPT = 50;
export const CLOSED_RETENTION_MS = 30 * 24 * 3_600_000;
const LIVE = ['open', 'answered'] as const;
const CLOSED = escalationStates.filter((state) => state !== 'open' && state !== 'answered');

export interface EscalationDeps extends ServiceDeps {
  onDigest(item: Omit<DigestItem, 'id' | 'at'>): void;
}

export interface EscalationRecord {
  escalation: Escalation;
  /** The binding the accepted answer signed. */
  binding: VerdictBinding | null;
  /** Desktop epoch of the last publish. */
  epoch: string | null;
}

/** Reads return the caller's own copy or the stored object; a change is kept only once `put`. */
export interface EscalationStore {
  /** All of `fn`'s writes land, or none do. Not nested. */
  transaction<T>(fn: () => T): T;
  get(id: string): EscalationRecord | undefined;
  put(record: EscalationRecord): void;
  /** In creation order; `last` keeps only the newest. */
  inStates(states: readonly Escalation['state'][], last?: number): EscalationRecord[];
  nonce(value: string): Nonce | undefined;
  putNonce(nonce: Nonce): void;
  /** Without a `requestId`, every nonce. */
  dropNonces(requestId?: string): void;
  destructiveAnswersSince(at: number): number;
  addDestructiveAnswer(at: number): void;
  /** Forget what closed before `before`. */
  prune?(before: number): void;
  close?(): void;
}

const fail = (type: FactoryError) => err({ type });

export function createEscalationLifecycle(
  { clock, audit, onDigest }: EscalationDeps,
  store: EscalationStore
): EscalationService {
  const epochs = new Map<string, { epoch: string; since: number }>();
  const changes = createEmitter<void>();
  const changed = () => changes.emit();

  const retractAs = (record: EscalationRecord, reason: Escalation['retractReason']) => {
    record.escalation = { ...record.escalation, state: 'retracted', retractReason: reason };
    store.put(record);
  };

  const expire = (record: EscalationRecord) => {
    const e = record.escalation;
    const rule = ESCALATION_KINDS[e.kind];
    if (rule.onExpiry === 'defer') {
      // The alarm stays visible, quieter, until the check recovers.
      record.escalation = { ...e, urgency: 'digest', expiresAt: clock.now() + rule.ttlMs };
      store.put(record);
      return;
    }
    const dropped = rule.onExpiry === 'expire';
    record.escalation = { ...e, state: 'expired', settledAt: dropped ? clock.now() : null };
    store.put(record);
    if (dropped) {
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
    for (const stale of store.inStates(LIVE)) {
      // Read again: a digest listener may have swept this one already.
      const record = store.get(stale.escalation.id)!;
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
    store.prune?.(now - CLOSED_RETENTION_MS);
    if (touched) changed();
  };

  const live = (dedupeKey: string) =>
    store.inStates(LIVE).find((r) => r.escalation.dedupeKey === dedupeKey);

  const owned = (producerDeviceId: string | null, id: string): FactoryResult<EscalationRecord> => {
    sweep();
    const record = store.get(id);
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
        if (boundChanged && previous.state === 'answered') existing.binding = null;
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
        store.transaction(() => {
          store.put(existing);
          if (!boundChanged) return;
          store.dropNonces(previous.id);
          if (previous.state !== 'answered') return;
          audit.append({
            at: clock.now(),
            type: 'settle',
            deviceId: previous.answer?.deviceId ?? null,
            requestId: previous.id,
            bindingHash: previous.bindingHash,
            detail: 'stale: bound changed',
          });
        });
        changed();
        return ok({ id: previous.id, deduped: true, revision: existing.escalation.revision });
      }

      const now = clock.now();
      const id = randomToken(16);
      store.put({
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
      const e = store.get(id)?.escalation;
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
      store.putNonce(nonce);
      return ok({ escalation: e, nonce: { nonce: nonce.nonce, expiresAt: nonce.expiresAt } });
    },

    async answer(by, { binding, proof }, check) {
      sweep();

      // Reads the store each time: the proof check awaits, and a racing answer or a republish may win.
      const validate = (): FactoryResult<{ record: EscalationRecord; nonce: Nonce | null }> => {
        const record = store.get(binding.requestId);
        if (!record) return fail('not_found');
        const e = record.escalation;
        const refused = refusal(e);
        if (refused) return fail(refused);
        const choice = e.choices.find((c) => c.id === binding.choiceId);
        if (!choice) return fail('unknown_choice');
        if (!choice.roles.includes(by.role)) return fail('choice_forbidden_for_role');
        if (binding.bindingHash !== e.bindingHash || binding.revision !== e.revision) {
          return fail('stale_binding');
        }
        if (binding.deviceId !== by.deviceId) return fail('bad_signature');
        // The desktop connection's hello signature covers it.
        if (by.role === 'desktop') return ok({ record, nonce: null });
        const nonce = store.nonce(binding.nonce);
        if (!nonce || nonce.deviceId !== by.deviceId || nonce.requestId !== e.id || nonce.usedAt) {
          return fail('nonce_used');
        }
        if (clock.now() >= nonce.expiresAt) return fail('expired');
        if (binding.expiresAt !== nonce.expiresAt) return fail('stale_binding');
        const recent = store.destructiveAnswersSince(clock.now() - 3_600_000);
        return choice.destructive && recent >= MAX_DESTRUCTIVE_PHONE_ANSWERS_PER_HOUR
          ? fail('rate_limited')
          : ok({ record, nonce });
      };

      if (by.role === 'phone') {
        const early = validate();
        if (!early.success) return early;
        if (!proof || !(await check(proof, await verdictChallenge(binding)))) {
          return fail('bad_signature');
        }
      }

      // The answer, the nonce's consumption and the audit entry land together.
      const result = store.transaction(() => {
        const valid = validate();
        if (!valid.success) return valid;
        const { record, nonce } = valid.data;
        const e = record.escalation;
        const now = clock.now();
        if (nonce) {
          store.putNonce({ ...nonce, usedAt: now });
          if (e.choices.find((c) => c.id === binding.choiceId)!.destructive) {
            store.addDestructiveAnswer(now);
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
        store.put(record);
        audit.append({
          at: now,
          type: 'verdict',
          deviceId: by.deviceId,
          requestId: e.id,
          bindingHash: e.bindingHash,
          detail: canonicalJson({ choiceId: binding.choiceId }),
        });
        return ok(record.escalation);
      });
      if (result.success) changed();
      return result;
    },

    list() {
      sweep();
      return [...store.inStates(LIVE), ...store.inStates(CLOSED, CLOSED_KEPT)].map(
        (r) => r.escalation
      );
    },

    verdicts(producerDeviceId) {
      sweep();
      return store
        .inStates(['answered', 'expired'])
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
      store.transaction(() => {
        store.put(found.data);
        audit.append({
          at: clock.now(),
          type: 'settle',
          deviceId: producerDeviceId,
          requestId: id,
          bindingHash: e.bindingHash,
          detail: outcome,
        });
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
      store.transaction(() => {
        for (const record of store.inStates(LIVE)) {
          record.escalation = { ...record.escalation, state: 'expired' };
          store.put(record);
        }
        store.dropNonces();
      });
      changed();
    },

    onChange: (listener) => changes.subscribe(listener),
    dispose: () => store.close?.(),
  };
}
