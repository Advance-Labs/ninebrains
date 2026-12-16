import type { SessionController } from '@emdash/core/primitives/session-control/api';
import { toast } from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disposeAllPtys, FrontendPty } from '@core/features/terminals/api/browser/pty/pty';
import { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';
import { getCellMetrics } from '@core/features/terminals/api/browser/pty/xterm-cell-metrics';
import { PtyPane } from '@core/features/terminals/contributions/browser/pty/pty-pane';

const host = vi.hoisted(() => ({
  clipboardWriteText: vi.fn(async () => {}),
  persistClipboardImage: vi.fn(async () => ({ success: false })),
  getPlatform: async () => 'linux',
  events: { subscribe: async () => () => {} },
}));
const resolveDroppedFile = vi.hoisted(() => vi.fn());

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
  resolveDroppedFile,
}));

// Not `vi.mock` with `importOriginal`: that holds one intercepted request open until the whole UI
// barrel has loaded. In a full run 10,000 newer requests pass it first, and Playwright drops it and
// ends the run.
const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');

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

function type(session: Session, text: string) {
  const input = session.pty.terminal.textarea!;
  input.focus();
  input.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: text,
      keyCode: text.toUpperCase().charCodeAt(0),
      bubbles: true,
      cancelable: true,
    })
  );
}

function screenRect(session: Session) {
  const cell = getCellMetrics(session.pty.terminal)!;
  return {
    width: cell.width * session.pty.terminal.cols,
    height: cell.height * session.pty.terminal.rows,
  };
}

function expectFits(session: Session) {
  const screen = screenRect(session);
  expect(screen.width).toBeLessThanOrEqual(session.pty.ownedContainer.clientWidth - 16);
  expect(screen.height).toBeLessThanOrEqual(session.pty.ownedContainer.clientHeight - 16);
  expect(session.pty.ownedContainer.clientHeight).toBeLessThan(container.clientHeight); // bar
}

describe('viewer layout', () => {
  it('scales the published size down to the pane, and back to 100% after a takeover', async () => {
    const s = createSession('scale');
    await show(s);
    const own = { cols: s.pty.terminal.cols, rows: s.pty.terminal.rows };
    s.transport.resize.mockClear(); // sent before anything was known about the session
    await s.publish(OTHER);

    expect([s.pty.terminal.cols, s.pty.terminal.rows]).toEqual([200, 60]);
    expect(s.pty.terminal.options.fontSize).toBeLessThan(13);
    expectFits(s);
    expect(s.transport.resize).not.toHaveBeenCalled();

    await s.publish({ ...MINE, since: 5 });
    expect(s.pty.terminal.options.fontSize).toBe(13);
    expect({ cols: s.pty.terminal.cols, rows: s.pty.terminal.rows }).toEqual(own);
    expect(s.transport.resize).toHaveBeenLastCalledWith(own.cols, own.rows, ME);
  });

  it('never enlarges a smaller session', async () => {
    const s = createSession('no-enlarge');
    await show(s);
    await s.publish(OTHER, 40, 10);
    expect(s.pty.terminal.cols).toBe(40);
    expect(s.pty.terminal.options.fontSize).toBe(13);
  });

  it('refits when the pane changes, without resizing the session', async () => {
    const s = createSession('refit');
    await show(s);
    s.transport.resize.mockClear();
    await s.publish(OTHER);
    const before = Number(s.pty.terminal.options.fontSize);
    await act(async () => {
      container.style.width = '450px';
      await settle();
    });
    expect(Number(s.pty.terminal.options.fontSize)).toBeLessThan(before);
    expect(s.pty.terminal.cols).toBe(200);
    expectFits(s);
    expect(s.transport.resize).not.toHaveBeenCalled();
  });

  it('applies a takeover that happened while parked', async () => {
    const s = createSession('parked');
    await show(s);
    await s.publish(MINE);
    s.transport.resize.mockClear();
    await act(async () => root.render(null));
    await s.publish({ ...OTHER, since: 9 }, 180, 50);
    expect(s.pty.terminal.cols).toBe(180);
    await show(s);
    expect(s.pty.terminal.cols).toBe(180);
    expectFits(s);
    expect(container.textContent).toContain('MacBook Pro is in control');
    expect(s.transport.resize).not.toHaveBeenCalled();
  });

  it('does not resize or claim from a hidden pane', async () => {
    const s = createSession('hidden');
    await s.publish(null);
    s.pty.resizeBackend(120, 40);
    s.pty.followPane(120, 40);
    expect(s.transport.resize).not.toHaveBeenCalled();
    expect(s.transport.takeControl).not.toHaveBeenCalled();
    expect(s.pty.terminal.cols).toBe(200);
  });

  it('selects the text under the pointer at a reduced size, also with mouse tracking on', async () => {
    const s = createSession('select');
    await show(s);
    await s.publish(OTHER);
    await write(s, '\x1b[?1002h\x1b[?1006hhello world');
    await settle();
    const cell = getCellMetrics(s.pty.terminal)!;
    const screen = s.pty.terminal.element!.querySelector('.xterm-screen')!;
    const rect = screen.getBoundingClientRect();
    const at = (col: number) => ({
      clientX: rect.left + cell.width * col,
      clientY: rect.top + cell.height / 2,
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      detail: 1,
    });
    screen.dispatchEvent(new MouseEvent('mousedown', at(0.1)));
    document.dispatchEvent(new MouseEvent('mousemove', at(5)));
    document.dispatchEvent(new MouseEvent('mouseup', at(5)));
    expect(s.pty.terminal.getSelection()).toBe('hello');
    expect(s.sent).toEqual([]);
    expect(s.transport.takeControl).not.toHaveBeenCalled();
  });
});

describe('viewer input', () => {
  it('takes control on the first key and sends it once', async () => {
    const s = createSession('first-key');
    await show(s);
    await s.publish(OTHER);
    await act(async () => {
      type(s, 'a');
      type(s, 'b');
      await settle();
    });
    expect(s.transport.takeControl).toHaveBeenCalledOnce();
    expect(s.sent).toEqual(['a', 'b']);
  });

  it('takes control for pasted and composed text', async () => {
    for (const enter of [
      (s: Session) => s.pty.terminal.paste('text'),
      (s: Session) => {
        const input = s.pty.terminal.textarea!;
        input.dispatchEvent(new CompositionEvent('compositionstart'));
        input.value = 'text';
        input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'text' }));
        input.dispatchEvent(new CompositionEvent('compositionend', { data: 'text' }));
      },
    ]) {
      const s = createSession(`enter-${Math.random()}`);
      await show(s);
      await s.publish(OTHER);
      await act(async () => {
        enter(s);
        await settle();
      });
      expect(s.transport.takeControl).toHaveBeenCalledOnce();
      expect(s.sent).toEqual(['text']);
    }
  });

  const QUERIES = '\x1b[c\x1b[6n\x1b[?2026$p\x1b]11;?\x07';

  it('drops replies to terminal queries from a viewer, and sends them as the controller', async () => {
    const s = createSession('replies');
    await show(s);
    await s.publish(OTHER);
    await write(s, QUERIES);
    expect(s.sent).toEqual([]);
    expect(s.transport.takeControl).not.toHaveBeenCalled();

    await s.publish(MINE);
    await write(s, QUERIES);
    expect(s.sent.length).toBeGreaterThanOrEqual(3);
  });

  it('forwards the wheel without taking control', async () => {
    const s = createSession('wheel');
    await show(s);
    await s.publish(OTHER);
    await write(s, '\x1b[?1002h\x1b[?1006h');
    s.pty.terminal.element!.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 120,
        clientX: 100,
        clientY: 100,
        bubbles: true,
        cancelable: true,
      })
    );
    expect(s.sent.join('')).toContain('\x1b[<65;');
    expect(s.transport.takeControl).not.toHaveBeenCalled();
  });

  it('writes OSC 52 to the clipboard only as the controller', async () => {
    const s = createSession('osc52');
    await show(s);
    await s.publish(OTHER);
    await write(s, `\x1b]52;c;${btoa('secret')}\x07`);
    expect(host.clipboardWriteText).not.toHaveBeenCalled();
    await s.publish(MINE);
    await write(s, `\x1b]52;c;${btoa('mine')}\x07`);
    expect(host.clipboardWriteText).toHaveBeenCalledExactlyOnceWith('mine');
  });

  it('names the other computer and takes over from the bar', async () => {
    const s = createSession('bar');
    await show(s);
    await s.publish(OTHER);
    expect(container.textContent).toContain('MacBook Pro is in control');
    await act(async () => {
      container.querySelector('button')!.click();
      await settle();
    });
    expect(s.transport.takeControl).toHaveBeenCalledOnce();
    expect(container.querySelector('button')).toBeNull();
    expect(document.activeElement).toBe(s.pty.terminal.textarea);
  });
});

describe('without session control', () => {
  it.each([
    ['local', false],
    ['older server', true],
  ])('sends everything and shows no bar (%s)', async (name, remote) => {
    const s = createSession(`plain-${name}`, remote);
    await s.publish(undefined);
    await show(s);
    expect(s.transport.resize).toHaveBeenCalledWith(s.pty.terminal.cols, s.pty.terminal.rows);
    await write(s, '\x1b[c');
    await act(async () => type(s, 'a'));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toBe('a');
    await write(s, `\x1b]52;c;${btoa('text')}\x07`);
    expect(host.clipboardWriteText).toHaveBeenCalledOnce();
    expect(container.querySelector('button')).toBeNull();
    expect(s.transport.takeControl).not.toHaveBeenCalled();
  });
});

describe('images', () => {
  const image = () => new File(['png'], 'shot.png', { type: 'image/png' });

  async function send(kind: 'paste' | 'drop', file: File) {
    const data = new DataTransfer();
    data.items.add(file);
    const target = container.querySelector('[data-terminal-container]')!;
    await act(async () => {
      target.dispatchEvent(
        kind === 'paste'
          ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
          : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true })
      );
      await settle();
    });
  }

  it.each(['paste', 'drop'] as const)('uploads on %s and inserts the host path', async (kind) => {
    const s = createSession(`upload-${kind}`);
    s.transport.uploadImage.mockResolvedValue({ success: true, data: { path: '/up/1.png' } });
    await show(s);
    await s.publish(MINE);
    await send(kind, image());
    expect(s.transport.uploadImage).toHaveBeenCalledOnce();
    expect(s.sent.join('')).toContain('/up/1.png');
    expect(resolveDroppedFile).not.toHaveBeenCalled();
  });

  it.each(['paste', 'drop'] as const)('inserts nothing when a %s upload fails', async (kind) => {
    const s = createSession(`fail-${kind}`);
    s.transport.uploadImage.mockResolvedValue({
      success: false,
      error: { type: 'io', message: 'Disk is full' },
    });
    await show(s);
    await s.publish(MINE);
    await send(kind, image());
    expect(s.sent).toEqual([]);
    expect(toastError).toHaveBeenCalledOnce();
  });

  it.each(['paste', 'drop'] as const)('keeps using local paths on %s locally', async (kind) => {
    resolveDroppedFile.mockResolvedValue('/local/shot.png');
    const s = createSession(`local-${kind}`, false);
    await show(s);
    await send(kind, image());
    expect(s.transport.uploadImage).not.toHaveBeenCalled();
    expect(s.sent.join('')).toContain('/local/shot.png');
  });
});
