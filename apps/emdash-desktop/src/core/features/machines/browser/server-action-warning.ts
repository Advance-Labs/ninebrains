export type DisruptiveServerAction = 'stop' | 'restart' | 'update';

/** Connections other than this desktop's; null when the server cannot say. */
export type OtherClients = number | null;

const ACTIONS: Record<DisruptiveServerAction, { title: string; confirmLabel: string }> = {
  stop: { title: 'Shut down the workspace server?', confirmLabel: 'Shut down' },
  restart: { title: 'Restart the workspace server?', confirmLabel: 'Restart' },
  update: { title: 'Update the workspace server?', confirmLabel: 'Update' },
};

/**
 * The warning to show before an action that disconnects everyone, or null when this desktop is the
 * only one connected. The count is of connections, which is not always the number of computers, so
 * the text says so.
 */
export function serverActionWarning(
  action: DisruptiveServerAction,
  others: OtherClients,
  tmux: boolean | undefined
): { title: string; description: string; confirmLabel: string } | null {
  if (others === 0) return null;
  const who =
    others === null
      ? 'This server did not say whether other computers are connected. Any that are will be disconnected.'
      : `${describeOtherClients(others)}, will be disconnected too.`;
  const when =
    action === 'stop'
      ? 'Nobody can use this machine until the server is started again.'
      : 'They reconnect when the server is back.';
  return { ...ACTIONS[action], description: [who, when, survival(tmux)].join(' ') };
}

export function describeOtherClients(others: number): string {
  return others === 1
    ? '1 other connection, usually another computer'
    : `${others} other connections, usually other computers`;
}

function survival(tmux: boolean | undefined): string {
  const kept =
    'Agents and terminals running in tmux keep running. Chat sessions lose the reply in progress. Tasks and saved conversations are kept.';
  return tmux === false
    ? `${kept} tmux is off by default on this machine, so agents and terminals started without it will end.`
    : `${kept} Anything started without tmux will end.`;
}
