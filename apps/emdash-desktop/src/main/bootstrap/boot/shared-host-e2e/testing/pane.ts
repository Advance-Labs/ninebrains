import { formatHostRef } from '@emdash/core/primitives/host/api';
import { findTerminalSession } from '@emdash/core/runtimes/terminals/api';
import type { Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import { createInProcessWire } from '@emdash/wire/rpc';
import { observe, remote } from '@emdash/wire/state';
import xterm from '@xterm/xterm';
import { autorun } from 'mobx';
import { conversationsContract } from '@core/features/conversations/api';
import { terminalsContract } from '@core/features/terminals/api';
import type { TerminalDimensions } from '@core/features/terminals/api/browser/pty/pty-dimensions';
import {
  SessionControl,
  type PublishedSession,
  type SessionControlTransport,
} from '@core/features/terminals/api/browser/pty/session-control';
import { trackInputOrigin } from '@core/features/terminals/api/browser/pty/terminal-input-origin';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import type { Desktop } from './desktop';

export type Pane = Awaited<ReturnType<typeof openPane>>;

/** What a pane shows: an agent of a task, a saved terminal, or a terminal it creates. */
export type PaneTarget = { projectId: string; taskId: string } & (
  | { conversationId: string }
  | { terminalId: string; create?: { name: string } }
);

/**
 * A terminal on screen: the app's xterm, log sink and session control over the app's wire
 * contracts, joined the way the terminal and conversation managers join them. Left out: React, the
 * DOM renderer and fonts.
 */
export async function openPane(desktop: Desktop, target: PaneTarget, size: TerminalDimensions) {
  const scope = createScope({ label: `pane:${desktop.name}` });
  const terminal = new xterm.Terminal({ ...size, allowProposedApi: true });
  const { viewer } = desktop;
  const { projectId, taskId } = target;
  const opened = { projectId, taskId, initialSize: size, viewer };
  let latest: (PublishedSession & { status: string }) | undefined;
  let control: SessionControl;
  const publish = (session: typeof latest) => {
    latest = session;
    control.update(session);
  };
  const start = (transport: SessionControlTransport) => {
    control = new SessionControl({
      transport,
      isRemote: () => true,
      viewer: async () => viewer,
      onTakeControlFailed: () => desktop.problems.push('take control failed'),
    });
    control.setVisible(true, size);
  };
  const sink = () => createXtermLogSink(terminal, () => control.beginReplay());

  const report = (call: Promise<unknown>) =>
    void call.catch((error: unknown) => {
      if (!scope.disposed) desktop.problems.push(`terminal call failed: ${String(error)}`);
    });

  let log: ReplicaLog;
  if ('conversationId' in target) {
    const { conversationId } = target;
    const { client } = createInProcessWire(conversationsContract, desktop.conversations);
    const key = { conversationId };
    start({
      sendInput: (data) => report(client.tui.sendInput({ ...key, data })),
      resize: (cols, rows, as) =>
        report(client.tui.resize({ ...key, cols, rows, ...(as && { viewer: as }) })),
      takeControl: (input) => client.tui.takeControl({ ...key, ...input }),
      uploadImage: (image) => client.tui.uploadImage(key, image),
    });
    unwrap(await client.hydrateConversation({ ...opened, conversationId }));
    const sessions = remote(conversationsContract.tui.sessions, client.tui.sessions, { scope });
    observe(
      sessions({ host: formatHostRef(desktop.host), projectId }).states.list,
      ({ value }) => publish(value?.[conversationId]),
      { scope }
    );
    log = new ReplicaLog(client.tui.output.handle(key), { store: sink() });
  } else {
    const { client } = createInProcessWire(terminalsContract, desktop.terminals);
    const { terminalId: id, create } = target;
    const { key, sessionKey } = create
      ? unwrap(await client.create({ ...opened, id, name: create.name }))
      : unwrap(await client.hydrate({ ...opened, terminalId: id }));
    start({
      sendInput: (data) => report(client.sendInput({ ...key, data })),
      resize: (cols, rows, as) =>
        report(client.resize({ ...key, cols, rows, ...(as && { viewer: as }) })),
      takeControl: (input) => client.takeControl({ ...key, ...input }),
      uploadImage: (image) => client.uploadImage(key, image),
    });
    const sessions = remote(terminalsContract.sessions, client.sessions, { scope });
    observe(
      sessions({ workspaceId: key.workspaceId }).states.list,
      ({ value }) => publish(value ? findTerminalSession(value, sessionKey) : undefined),
      { scope }
    );
    log = new ReplicaLog(client.output.handle(key), { store: sink() });
  }

  const origin = trackInputOrigin(terminal);
  const input = terminal.onData((data) => control.sendInput(data, origin.classify(data)));
  // FrontendPty.applyLayout: the pane's own size, or the host's while another computer has control.
  const stopLayout = autorun(() => {
    const grid = control.followsPane ? control.desired : control.publishedSize;
    if (grid) terminal.resize(grid.cols, grid.rows);
  });
  await log.ready;

  return {
    /** Types as a person does: xterm reports it as user input. */
    type: (text: string) => terminal.input(text, true),
    resizePane: (cols: number, rows: number) => control.requestSize(cols, rows),
    role: () => control.role,
    controllerLabel: () => control.controllerLabel,
    session: () => latest,
    grid: () => [terminal.cols, terminal.rows],
    text(): string {
      const { active } = terminal.buffer;
      const lines = Array.from({ length: active.length }, (_, index) => active.getLine(index));
      return lines
        .map(
          (line, index) =>
            `${index && !line?.isWrapped ? '\n' : ''}${line?.translateToString(true)}`
        )
        .join('');
    },
    close(): void {
      stopLayout();
      input.dispose();
      origin.dispose();
      control.dispose();
      void log.dispose();
      void scope.dispose();
      terminal.dispose();
    },
  };
}

function unwrap<T>(result: Result<T, unknown>): T {
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data;
}
