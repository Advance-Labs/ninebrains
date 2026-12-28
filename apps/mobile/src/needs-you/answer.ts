/**
 * Everything an answer needs before the tap (§3.1, §3.4): a nonce, proof that the payload on the
 * screen is the one being signed, and each choice's challenge.
 */
import {
  bindingHash,
  verdictChallenge,
  type Escalation,
  type VerdictBinding,
} from '@emdash/core/runtimes/factory/api';
import type { PhoneWire } from '../lib/host';
import { refusalText } from './text';

/** Under the nonce's 5 minutes, so a slow reader never signs a dead one. */
export const TICKET_REFRESH_MS = 4 * 60_000;

export type Ticket = Map<string, { binding: VerdictBinding; challenge: Uint8Array<ArrayBuffer> }>;

/** Only what the table lets a phone pick: a desktop-only choice is never offered. */
export const phoneChoices = (e: Escalation) => e.choices.filter((c) => c.roles.includes('phone'));

/** Rejects with a message for the screen; without a ticket nothing can be signed. */
export async function prepareAnswer(
  wire: PhoneWire,
  shown: Escalation,
  deviceId: string
): Promise<Ticket> {
  const result = await wire.escalations.open({ id: shown.id });
  if (!result.success) throw new Error(refusalText(result.error.type));
  const { escalation: opened, nonce } = result.data;

  // Hashed here, never taken from the host: what was read, what it names, and what it just sent.
  const hash = await bindingHash(shown.bound);
  if (hash !== shown.bindingHash || (await bindingHash(opened.bound)) !== opened.bindingHash) {
    throw new Error('This request does not match its fingerprint. Do not answer it here.');
  }
  if (opened.id !== shown.id || opened.bindingHash !== hash || opened.revision !== shown.revision) {
    throw new Error('This request changed while it was opening. Go back and open it again.');
  }

  const ticket: Ticket = new Map();
  for (const { id: choiceId } of phoneChoices(shown)) {
    const binding: VerdictBinding = {
      requestId: shown.id,
      choiceId,
      bindingHash: hash,
      revision: shown.revision,
      deviceId,
      expiresAt: nonce.expiresAt,
      nonce: nonce.nonce,
    };
    ticket.set(choiceId, { binding, challenge: new Uint8Array(await verdictChallenge(binding)) });
  }
  return ticket;
}
