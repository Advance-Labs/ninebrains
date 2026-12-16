import type { SessionController } from '@emdash/core/primitives/session-control/api';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disposeAllPtys, FrontendPty } from '@core/features/terminals/api/browser/pty/pty';
import { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';
import { PtyPane } from '@core/features/terminals/contributions/browser/pty/pty-pane';

const host = vi.hoisted(() => ({
  clipboardWriteText: vi.fn(async () => {}),
  persistClipboardImage: vi.fn(async () => ({ success: false })),
  getPlatform: async () => 'linux',
  events: { subscribe: async () => () => {} },
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => host,
  copyTextToClipboard: host.clipboardWriteText,
  openExternal: vi.fn(),
}));
vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({ get: async () => ({ fontSize: 13 }) }),
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: () => ({ attachRef: () => {}, instance: undefined }),
}));
vi.mock('@core/features/terminals/api/browser/pty/terminal-image-injection', () => ({
  resolveDroppedFile: vi.fn(),
}));
const ME = { viewerId: 'me', label: 'Windows PC' };
const OTHER: SessionController = { viewerId: 'other', label: 'MacBook Pro', since: 1 };
const MINE: SessionController = { ...ME, since: 2 };

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The few utilities the pane layout relies on; the app stylesheet is not loaded here.
  const style = document.createElement('style');
  style.textContent = `
    .h-full { height: 100%; } .w-full { width: 100%; } .min-h-0 { min-height: 0; }
    .flex { display: flex; } .flex-col { flex-direction: column; } .shrink-0 { flex-shrink: 0; }
  `;
  document.head.appendChild(style);
});

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  Object.assign(container.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '700px',
    height: '400px',
  });
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  disposeAllPtys();
  container.remove();
});

function createSession(sessionId: string, remote = true) {
  const sent: string[] = [];
  const transport = {
    sendInput: vi.fn((data: string) => void sent.push(data)),
    resize: vi.fn(),
    takeControl: vi.fn(async () => ({ success: true as const, data: undefined })),
    uploadImage: vi.fn(),
  };
  const control = new SessionControl({
    transport: transport as never,
    isRemote: () => remote,
    viewer: async () => ME,
  });
  const pty = new FrontendPty(sessionId, undefined, undefined, undefined, {
    connect: () => () => {},
    sendInput: (data, origin) => control.sendInput(data, origin),
    resize: (cols, rows) => control.requestSize(cols, rows),
    control,
  });
  const publish = async (
    controller: SessionController | null | undefined,
    cols = 200,
    rows = 60
  ) => {
    await act(async () => {
      control.update({ cols, rows, startedAt: 1, controller });
      await settle();
    });
  };
  return { sessionId, pty, control, transport, sent, publish };
}

type Session = ReturnType<typeof createSession>;

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

async function show(session: Session) {
  await act(async () => {
    root.render(<PtyPane sessionId={session.sessionId} pty={session.pty} workspaceId="w" />);
    await settle();
  });
}

const write = (session: Session, data: string) =>
  new Promise<void>((resolve) => session.pty.terminal.write(data, resolve));

describe('taking control from the pane', () => {
  it('does not turn a viewer wheel into arrow keys in a full-screen program', async () => {
    const s = createSession('wheel-keys');
    await show(s);
    await write(s, '\x1b[?1049h');
    const wheel = () =>
      s.pty.terminal.element!.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true })
      );
    await s.publish(OTHER);
    wheel();
    expect(s.sent).toEqual([]);
    expect(s.transport.takeControl).not.toHaveBeenCalled();
    await s.publish(MINE);
    wheel();
    expect(s.sent.join('')).toContain('\x1b[B');
  });

  function pointer(s: Session, type: string, x: number, init: MouseEventInit = {}) {
    const screen = s.pty.terminal.element!.querySelector('.xterm-screen')!;
    const rect = screen.getBoundingClientRect();
    screen.dispatchEvent(
      new MouseEvent(type, {
        clientX: rect.left + x,
        clientY: rect.top + 5,
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        ...init,
      })
    );
  }
  function click(s: Session, init: MouseEventInit = {}, to = 20) {
    pointer(s, 'mousedown', 20, { buttons: 1, ...init });
    if (to !== 20) pointer(s, 'mousemove', to, { buttons: 1, ...init });
    pointer(s, 'mouseup', to, init);
    pointer(s, init.button ? 'auxclick' : 'click', to, init);
  }
  const doubleClickTime = () => new Promise((resolve) => setTimeout(resolve, 600));

  it.each([
    ['', 'plain text'],
    ['\x1b[?1002h\x1b[?1006h', 'mouse tracking'],
  ])('takes control on a click in the pane %#', async (mode, name) => {
    const s = createSession(`click-${name}`);
    await show(s);
    await s.publish(OTHER);
    await write(s, `${mode}hello world`);
    await act(async () => {
      click(s);
      await doubleClickTime();
    });
    expect(s.transport.takeControl).toHaveBeenCalledOnce();
    expect(s.sent).toEqual([]);
  });

  it('does not take control to select, copy, hover, scroll, focus or open a menu', async () => {
    const s = createSession('not-a-click');
    await show(s);
    await s.publish(OTHER);
    await write(s, 'hello world');
    await act(async () => {
      pointer(s, 'mousemove', 30);
      s.pty.terminal.blur();
      s.pty.terminal.focus();
      click(s, {}, 60); // drag
      await doubleClickTime();
      click(s); // clears that selection
      await doubleClickTime();
      click(s);
      click(s, { detail: 2 }); // selects a word
      await doubleClickTime();
      s.pty.terminal.clearSelection();
      click(s, { button: 2 });
      click(s, { ctrlKey: true });
      await doubleClickTime();
    });
    expect(s.transport.takeControl).not.toHaveBeenCalled();
  });

  it('says when it cannot tell who is in control, and offers to retry', async () => {
    const s = createSession('cannot-tell');
    await show(s);
    const retry = vi.spyOn(s.control, 'retryControl');
    await act(async () => s.control.setStalled(true));
    expect(container.textContent).toContain('Cannot tell which computer is in control');
    const button = container.querySelector('button')!;
    expect(button.textContent).toBe('Retry');
    await act(async () => button.click());
    expect(retry).toHaveBeenCalledOnce();
    expect(s.transport.takeControl).not.toHaveBeenCalled();
    await s.publish(MINE);
    expect(container.querySelector('button')).toBeNull();
  });
});
