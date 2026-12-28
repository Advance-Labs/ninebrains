/** What the request screen says, and how it makes text from outside safe to read. */
import type { Escalation, FactoryError } from '@emdash/core/runtimes/factory/api';

/**
 * Control, zero-width and bidi characters can hide or reorder what is being approved, so they are
 * shown as codes. Everything else, and lines and tabs, stays as it is.
 */
export function reveal(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, (char) => {
      return `\\u{${char.codePointAt(0)!.toString(16)}}`;
    });
}

export interface TextPart {
  text: string;
  flag: 'link' | 'mention' | null;
}

// ponytail: a bare domain (evil.com) is not flagged, only shown; add a TLD list if that misleads.
const FLAGGED =
  /(<[!@#][^>\n]*>|@\w[\w/-]*)|(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|javascript|data|tel):|www\.)\S+/giu;

/** Splits a draft so its links and mentions stand out. The parts joined are the text. */
export function flagText(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of text.matchAll(FLAGGED)) {
    if (match.index > end) parts.push({ text: text.slice(end, match.index), flag: null });
    parts.push({ text: match[0], flag: match[1] ? 'mention' : 'link' });
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push({ text: text.slice(end), flag: null });
  return parts;
}

/** Who acts on the answer: E-03's bridge on the Mac, or the monitor on the host. */
const actor = (e: Escalation) => (e.producer === 'desktop' ? 'the desktop' : 'the host');

/**
 * What became of a request, or `null` while it waits for an answer. `answeredRevision` is the one
 * this phone answered: a request whose payload changes after the answer opens again (§3.1).
 */
export function outcome(
  e: Escalation,
  deviceId: string,
  answeredRevision: number | undefined
): string | null {
  const answeredElsewhere =
    e.answer && e.answer.deviceId !== deviceId
      ? `Answered on ${e.answer.role === 'desktop' ? 'the Mac' : 'another phone'}`
      : null;
  switch (e.state) {
    case 'open':
      return answeredRevision !== undefined && answeredRevision !== e.revision
        ? 'Changed before it applied. Read it again.'
        : null;
    case 'answered':
      return answeredElsewhere ?? `Recorded, waiting for ${actor(e)}`;
    case 'applied':
      return answeredElsewhere ?? 'Applied';
    case 'stale':
      return 'Changed before it applied';
    case 'expired':
      return e.answer ? `Expired before it reached ${actor(e)}` : 'Expired without an answer';
    case 'retracted':
      return {
        answered_elsewhere: 'Answered on another device',
        producer_gone: `Withdrawn: ${actor(e)} is gone`,
        superseded: 'Replaced by a newer request',
        resolved: 'No longer needed',
      }[e.retractReason ?? 'resolved'];
  }
}

export function refusalText(error: FactoryError): string {
  switch (error) {
    case 'already_answered':
      return 'Already answered on another device.';
    case 'expired':
    case 'nonce_used':
      return 'That took too long. Try again.';
    case 'stale_binding':
      return 'This request changed before the answer arrived. Read it again.';
    case 'rate_limited':
      return 'Too many approvals from the phone this hour. Open it on the Mac.';
    case 'bad_signature':
      return 'The host did not accept this phone’s passkey. Open it on the Mac.';
    default:
      return 'The host refused the answer. Open it on the Mac.';
  }
}
