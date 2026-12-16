import type { IExecutionContext } from '#primitives/exec/api';
import {
  inspectTmuxSessions,
  parseTmuxSessionInventory,
  type TmuxServerState,
  type TmuxSessionInventoryEntry,
} from './tmux-commands';
import {
  decodeLegacyTmuxSessionName,
  isTmuxSessionOf,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  parseTmuxSessionIdentity,
  requestedTmuxIdentities,
} from './tmux-identity';

export type ResolvedTmuxSession = {
  name: string;
  exists: boolean;
  writeIdentity: boolean;
  /**
   * The tmux server generation this resolution saw. Recording it at spawn is what later
   * lets an exit be attributed to the server dying rather than to the session ending:
   * `exists: false` alone cannot tell a dead server from a name that simply missed.
   */
  serverState: TmuxServerState;
  serverPid: number | null;
};

export type TmuxSessionQuery = {
  /** The identity new sessions get; see `tmuxSessionIdentity`. */
  identity: string;
  /** Identities the same session may carry from before the upgrade. Matched exactly. */
  aliases?: readonly string[];
  label: string;
};

export type TmuxSessionMatch = {
  session: TmuxSessionInventoryEntry;
  /** False for a base64-named session, which is recognized by its name alone. */
  writeIdentity: boolean;
};

/**
 * Every tmux session that is the queried terminal or conversation, best match first.
 *
 * More than one is possible right after an upgrade: two desktops could each have started the
 * same conversation under their own project id. Attaching takes the first, and killing must
 * take them all, or the next start would attach to the leftover.
 */
export function matchTmuxSessions(
  sessions: readonly TmuxSessionInventoryEntry[],
  query: TmuxSessionQuery
): TmuxSessionMatch[] {
  const exact = [query.identity, ...(query.aliases ?? [])];
  const wanted = parseTmuxSessionIdentity(query.identity);
  const byRecency = [...sessions].sort((a, b) => b.activity - a.activity);
  const matches = new Map<string, TmuxSessionMatch>();
  const add = (session: TmuxSessionInventoryEntry | undefined, writeIdentity: boolean) => {
    if (session && !matches.has(session.name)) {
      matches.set(session.name, { session, writeIdentity });
    }
  };

  for (const identity of exact) {
    for (const session of byRecency) if (session.identity === identity) add(session, true);
  }
  for (const identity of exact) {
    const legacyName = makeLegacyTmuxSessionName(identity);
    add(
      sessions.find((session) => session.name === legacyName),
      false
    );
  }
  for (const session of byRecency) {
    const identity = session.identity ?? decodeLegacyTmuxSessionName(session.name);
    if (identity && wanted && isTmuxSessionOf(identity, wanted)) {
      add(session, session.identity !== null);
    }
  }
  for (const identity of exact) {
    const name = makeTmuxSessionName(identity, query.label);
    add(
      sessions.find((session) => session.name === name),
      true
    );
  }
  return [...matches.values()];
}

export async function resolveTmuxSession(
  ctx: IExecutionContext,
  query: TmuxSessionQuery
): Promise<ResolvedTmuxSession> {
  const { server: serverState, serverPid, sessions } = await inspectTmuxSessions(ctx);
  const generation = { serverState, serverPid };
  const match = matchTmuxSessions(sessions, query)[0];
  if (match) {
    const { session, writeIdentity } = match;
    return { name: session.name, exists: true, writeIdentity, ...generation };
  }
  const name = makeTmuxSessionName(query.identity, query.label);
  return { name, exists: false, writeIdentity: true, ...generation };
}

/** Names of all sessions that are the queried terminal or conversation. */
export async function findTmuxSessionNames(
  ctx: IExecutionContext,
  query: TmuxSessionQuery
): Promise<string[]> {
  const { sessions } = await inspectTmuxSessions(ctx);
  return matchTmuxSessions(sessions, query).map(({ session }) => session.name);
}

/**
 * Names of the sessions that any of `identities` refers to. The identities may use either the
 * current or an older form, and may come from another desktop's project and task ids.
 */
export async function findTmuxSessionNamesByIdentity(
  ctx: IExecutionContext,
  identities: readonly string[]
): Promise<Set<string>> {
  const exact = new Set(identities);
  const wanted = identities.flatMap(requestedTmuxIdentities);
  const found = new Set<string>();
  for (const session of (await inspectTmuxSessions(ctx)).sessions) {
    const identity = session.identity ?? decodeLegacyTmuxSessionName(session.name);
    if (!identity) continue;
    if (exact.has(identity) || wanted.some((ref) => isTmuxSessionOf(identity, ref))) {
      found.add(session.name);
    }
  }
  return found;
}

export async function listTmuxSessionActivity(
  ctx: IExecutionContext
): Promise<Map<string, number>> {
  return activityByHandle((await inspectTmuxSessions(ctx)).sessions);
}

export function parseTmuxSessionActivity(output: string): Map<string, number> {
  return activityByHandle(parseTmuxSessionInventory(output));
}

export function tmuxIdentityActivityKey(identity: string): string {
  return `identity:${identity}`;
}

function activityByHandle(
  sessions: readonly { name: string; activity: number; identity: string | null }[]
): Map<string, number> {
  const activity = new Map<string, number>();
  for (const session of sessions) {
    activity.set(session.name, session.activity);
    if (session.identity) activity.set(tmuxIdentityActivityKey(session.identity), session.activity);
  }
  return activity;
}
