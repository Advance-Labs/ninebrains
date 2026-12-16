import type { IDisposable, Terminal } from '@xterm/xterm';

/**
 * Why a terminal produced input.
 * - `user`: typing, paste, drop, IME, or a deliberate action such as prompt injection.
 * - `scroll`: the mouse wheel, reported as such to programs that track the mouse (tmux, vim).
 * - `scroll-keys`: the mouse wheel, turned into arrow keys for full-screen programs that do not.
 *   They move a selection or a cursor, so to the program they are typing.
 * - `pointer`: clicks and movement reported to a program that tracks the mouse.
 * - `reply`: xterm answering a query or reporting focus, without anybody acting.
 */
export type InputOrigin = 'user' | 'scroll' | 'scroll-keys' | 'pointer' | 'reply';

const MOUSE_REPORT = /^\x1b\[<(\d+);\d+;\d+[Mm]/;
const WHEEL_BUTTON_FLAG = 64;

// Device attributes, cursor position, mode and window reports, focus, and OSC/DCS answers.
const AUTOMATIC_REPLY =
  /^\x1b(?:\[[?>]?[\d;]*c|\[\??\d+;\d+R|\[\d+n|\[\??\d+;\d+\$y|\[\d+;\d+;\d+t|\[[IO]$|\]|P)/;

type XtermUserInput = {
  _core?: { coreService?: { onUserInput?: (listener: () => void) => IDisposable } };
};

export interface InputOriginTracker {
  /** Call from the `onData` handler, once per event. */
  classify(data: string): InputOrigin;
  dispose(): void;
}

/**
 * xterm's `onData` does not say whether a person caused the data. Its core service does, through
 * an event fired just before it. That event is private, so if a future version drops it this
 * falls back to recognising the replies xterm is known to send.
 */
export function trackInputOrigin(terminal: Terminal): InputOriginTracker {
  let userInput = false;
  let wheel = false;
  const subscription = (terminal as unknown as XtermUserInput)._core?.coreService?.onUserInput?.(
    () => {
      userInput = true;
    }
  );
  // In the alternate buffer xterm turns the wheel into arrow keys, which look like typing.
  // Both happen inside xterm's own wheel listener, so the flag is gone before the next event.
  terminal.attachCustomWheelEventHandler(() => {
    wheel = true;
    queueMicrotask(() => {
      wheel = false;
    });
    return true;
  });

  return {
    classify(data) {
      const byUser = subscription ? userInput : !AUTOMATIC_REPLY.test(data);
      userInput = false;
      if (!byUser) return 'reply';
      const report = MOUSE_REPORT.exec(data);
      if (!report) return wheel ? 'scroll-keys' : 'user';
      return Number(report[1]) & WHEEL_BUTTON_FLAG ? 'scroll' : 'pointer';
    },
    dispose() {
      subscription?.dispose();
      terminal.attachCustomWheelEventHandler(() => true);
    },
  };
}
