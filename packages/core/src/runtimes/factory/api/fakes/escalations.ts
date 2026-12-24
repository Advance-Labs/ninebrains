/** In-memory escalation store: the §3.1 lifecycle over Maps. */
import type { Nonce } from '../devices';
import {
  createEscalationLifecycle,
  type EscalationDeps,
  type EscalationRecord,
  type EscalationStore,
} from '../lifecycle';
import type { EscalationService } from '../services';

function createMemoryStore(): EscalationStore {
  const records = new Map<string, EscalationRecord>();
  const nonces = new Map<string, Nonce>();
  const destructiveAnswers: number[] = [];
  return {
    transaction: (fn) => fn(),
    get: (id) => records.get(id),
    put: (record) => void records.set(record.escalation.id, record),
    inStates(states, last = 0) {
      const found = [...records.values()].filter((r) => states.includes(r.escalation.state));
      return found.slice(-last);
    },
    nonce: (value) => nonces.get(value),
    putNonce: (nonce) => void nonces.set(nonce.nonce, nonce),
    dropNonces(requestId) {
      for (const [key, nonce] of nonces) {
        if (requestId === undefined || nonce.requestId === requestId) nonces.delete(key);
      }
    },
    destructiveAnswersSince: (at) => destructiveAnswers.filter((t) => t > at).length,
    addDestructiveAnswer: (at) => void destructiveAnswers.push(at),
  };
}

export function createInMemoryEscalations(deps: EscalationDeps): EscalationService {
  return createEscalationLifecycle(deps, createMemoryStore());
}
