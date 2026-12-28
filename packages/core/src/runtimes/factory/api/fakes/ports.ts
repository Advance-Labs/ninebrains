/** Fakes of the §3.7 ports. */
import { err, ok } from '@emdash/shared';
import type { PushPayload, PushSubscription } from '../devices';
import type { TriageVerdict } from '../events';
import type {
  AuditEntry,
  AuditLog,
  EscalationPublisher,
  GitHubAppTokenMinter,
  PushSender,
  SecretName,
  SecretStore,
  TriageModel,
} from '../ports';
import type { EscalationService } from '../services';

export function createFakeAuditLog(): AuditLog & { entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return {
    entries,
    append: (entry) => void entries.push(entry),
    wasSent: (eventId) =>
      entries.some((e) => e.type === 'send' && JSON.parse(e.detail).eventId === eventId),
  };
}

export function createFakePushSender(): PushSender & {
  sent: Array<{ sub: PushSubscription; payload: PushPayload }>;
} {
  const sent: Array<{ sub: PushSubscription; payload: PushPayload }> = [];
  return {
    sent,
    // The host's placeholder until N-05: with a made-up key a phone would subscribe to nothing.
    applicationServerKey: async () => null,
    async send(sub, payload) {
      sent.push({ sub, payload });
      return ok();
    },
  };
}

export function createFakeSecretStore(): SecretStore {
  const secrets = new Map<SecretName, string>();
  return {
    async get(name) {
      const value = secrets.get(name);
      return value === undefined ? err('missing') : ok(value);
    },
    async set(name, value) {
      secrets.set(name, value);
      return ok();
    },
  };
}

export function createFakeTokenMinter(now: () => number = Date.now): GitHubAppTokenMinter {
  return { mint: async () => ok({ token: 'fake-installation-token', expiresAt: now() + 60_000 }) };
}

export function createFakeTriageModel(
  verdict: TriageVerdict = { action: 'digest', reason: 'fake', draftText: null, job: null }
): TriageModel {
  return { run: async () => ok(verdict) };
}

/** The desktop side of the escalation port, over an in-process store. */
export function createFakeEscalationPublisher(
  escalations: EscalationService,
  deviceId: string
): EscalationPublisher {
  return {
    async publish(input) {
      const result = await escalations.publish({ role: 'desktop', deviceId }, input);
      if (result.success) return ok(result.data);
      const { type } = result.error;
      return err(type === 'forbidden_kind' || type === 'invalid_input' ? type : 'unavailable');
    },
    onVerdict(handler) {
      const seen = new Set<string>();
      const deliver = () => {
        for (const verdict of escalations.verdicts(deviceId)) {
          const key = `${verdict.id}:${verdict.binding?.nonce ?? 'expired'}`;
          if (seen.has(key)) continue;
          seen.add(key);
          handler(verdict);
        }
      };
      const unsubscribe = escalations.onChange(deliver);
      deliver();
      return unsubscribe;
    },
    async settle(id, outcome) {
      escalations.settle(deviceId, id, outcome);
    },
    async retract(id, reason) {
      escalations.retract(deviceId, id, reason);
    },
  };
}
