import type { Terminal } from '@xterm/xterm';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';

/** Further than this between press and release is a drag. */
const MAX_CLICK_TRAVEL_PX = 4;
/** The usual longest gap in a double click, which selects a word. */
const DOUBLE_CLICK_MS = 500;
/** A press this soon after the window gained focus was meant to bring it to the front. */
const WINDOW_ACTIVATION_MS = 150;

/**
 * Takes control when somebody clicks in a terminal another computer controls. Pressing is also how
 * text is selected and links are opened, so it only counts once it turns out to be neither. The
 * click itself is not passed on to the program.
 */
export function takeControlOnClick(
  terminal: Terminal,
  control: SessionControl,
  enabled: () => boolean
): () => void {
  const element = terminal.element;
  if (!element) return () => {};
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  let pressed: { x: number; y: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let windowFocusedAt = -Infinity;

  const cancel = () => {
    clearTimeout(timer);
    pressed = null;
  };

  element.addEventListener(
    'mousedown',
    (event) => {
      cancel();
      const plain =
        event.button === 0 &&
        event.detail <= 1 &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey;
      if (!plain || !enabled() || control.role !== 'viewer') return;
      if (event.timeStamp - windowFocusedAt < WINDOW_ACTIVATION_MS) return;
      if (terminal.hasSelection()) return; // this press clears it
      if (element.classList.contains('xterm-cursor-pointer')) return; // over a link
      pressed = { x: event.clientX, y: event.clientY };
    },
    options
  );
  window.addEventListener(
    'mouseup',
    (event) => {
      const from = pressed;
      pressed = null;
      if (!from || event.button !== 0) return;
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > MAX_CLICK_TRAVEL_PX) return;
      timer = setTimeout(() => {
        if (enabled() && control.role === 'viewer' && !terminal.hasSelection()) {
          void control.takeControl();
        }
      }, DOUBLE_CLICK_MS);
    },
    options
  );
  element.addEventListener('wheel', cancel, { ...options, passive: true });
  window.addEventListener(
    'focus',
    (event) => {
      if (event.target === window) windowFocusedAt = event.timeStamp;
    },
    options
  );
  window.addEventListener('blur', (event) => event.target === window && cancel(), options);

  return () => {
    cancel();
    abort.abort();
  };
}
