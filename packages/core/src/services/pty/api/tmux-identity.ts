import { createHash } from 'node:crypto';

export const LEGACY_TMUX_SESSION_PREFIX = 'emdash-';
export const TMUX_IDENTITY_OPTION = '@emdash_identity';
const TMUX_NAME_MAX_LENGTH = 48;
const TMUX_HASH_LENGTH = 10;

export function makeTmuxSessionName(identity: string, label = 'session'): string {
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, TMUX_HASH_LENGTH);
  const sanitized = sanitizeTmuxSessionLabel(label);
  const maxLabelLength = TMUX_NAME_MAX_LENGTH - TMUX_HASH_LENGTH - 1;
  const graphemes = Array.from(
    new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(sanitized),
    ({ segment }) => segment
  );
  return `${graphemes.slice(0, maxLabelLength).join('')}-${hash}`;
}

export function makeLegacyTmuxSessionName(identity: string): string {
  return `${LEGACY_TMUX_SESSION_PREFIX}${Buffer.from(identity, 'utf8').toString('base64url')}`;
}

export function decodeLegacyTmuxSessionName(sessionName: string): string | null {
  if (!sessionName.startsWith(LEGACY_TMUX_SESSION_PREFIX)) return null;
  const encoded = sessionName.slice(LEGACY_TMUX_SESSION_PREFIX.length);
  if (!encoded) return null;
  try {
    const identity = Buffer.from(encoded, 'base64url').toString('utf8');
    return makeLegacyTmuxSessionName(identity) === sessionName ? identity : null;
  } catch {
    return null;
  }
}

export function encodeTmuxIdentity(identity: string): string {
  const encoded = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
    'base64url'
  );
  return `v1:${encoded}`;
}

export function decodeTmuxIdentity(value: string): string | null {
  if (!value.startsWith('v1:')) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value.slice('v1:'.length), 'base64url').toString('utf8')
    );
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('version' in parsed) ||
      parsed.version !== 1 ||
      !('identity' in parsed) ||
      typeof parsed.identity !== 'string' ||
      !parsed.identity
    ) {
      return null;
    }
    return parsed.identity;
  } catch {
    return null;
  }
}

export type TmuxSessionKind = 'terminal' | 'conversation';

/**
 * The identity written to new tmux sessions. It holds only the terminal or conversation id, so
 * every desktop sharing this host names the same session.
 */
export function tmuxSessionIdentity(kind: TmuxSessionKind, id: string): string {
  return `${kind}:${id}`;
}

export type TmuxIdentityRef = { kind: TmuxSessionKind; id: string };

/**
 * Reads the identity of a tmux session, in the current form or one from before desktops shared
 * sessions:
 *
 * - `terminal:<id>` and `conversation:<id>`;
 * - `<resource key>:<project>:<task>:<id>`, an older shell; a resource key starts with `v1\0`;
 * - `<project>:<task>:<id>`, an older agent.
 *
 * Anything else returns null and may only ever be matched exactly: guessing an id out of an
 * unknown format could attach to, or kill, somebody else's session.
 */
export function parseTmuxSessionIdentity(identity: string): TmuxIdentityRef | null {
  const parts = identity.split(':');
  const id = parts.at(-1);
  if (!id) return null;
  if (identity.startsWith('v1\0')) return { kind: 'terminal', id };
  if (parts.length === 2 && (parts[0] === 'terminal' || parts[0] === 'conversation')) {
    return { kind: parts[0], id };
  }
  return isTaskScopedIdentity(identity) ? { kind: 'conversation', id } : null;
}

/**
 * The terminals and conversations a kill request may mean. Desktops name both kinds
 * `<project>:<task>:<id>` when they delete a task, so that form stands for either.
 */
export function requestedTmuxIdentities(identity: string): TmuxIdentityRef[] {
  const ref = parseTmuxSessionIdentity(identity);
  if (!ref) return [];
  if (!isTaskScopedIdentity(identity)) return [ref];
  return [
    { kind: 'terminal', id: ref.id },
    { kind: 'conversation', id: ref.id },
  ];
}

/** True when the session with identity `identity` is the terminal or conversation `wanted`. */
export function isTmuxSessionOf(identity: string, wanted: TmuxIdentityRef): boolean {
  const ref = parseTmuxSessionIdentity(identity);
  return ref?.kind === wanted.kind && ref.id === wanted.id;
}

function isTaskScopedIdentity(identity: string): boolean {
  return !identity.startsWith('v1\0') && /^[^:]+:[^:]+:[^:]+$/u.test(identity);
}

function sanitizeTmuxSessionLabel(label: string): string {
  const sanitized = label
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replaceAll(/[.:]+/gu, '-')
    .replaceAll(/[^\p{Letter}\p{Number}_-]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replaceAll(/^[-_]+|[-_]+$/gu, '');
  return sanitized || 'session';
}
