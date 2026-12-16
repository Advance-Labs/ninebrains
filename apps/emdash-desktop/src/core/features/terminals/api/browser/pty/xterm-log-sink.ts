import type { LogSink } from '@emdash/wire/live';
import type { LiveLogSnapshotData } from '@emdash/wire/rpc';
import type { Terminal } from '@xterm/xterm';

type XtermLogTerminal = Pick<Terminal, 'reset' | 'write'>;

const TRUNCATED_NOTICE = '\r\n[output truncated]\r\n';

/**
 * `beginReplay` runs before retained output is written and returns a function that runs once
 * xterm has parsed it, so a shared session can ignore replies to queries that are long answered.
 */
export function createXtermLogSink(
  terminal: XtermLogTerminal,
  beginReplay?: () => () => void
): LogSink {
  return {
    reset(data: LiveLogSnapshotData) {
      terminal.reset();
      if (data.truncated) terminal.write(TRUNCATED_NOTICE);
      if (data.text.length === 0) return;
      if (beginReplay) terminal.write(data.text, beginReplay());
      else terminal.write(data.text);
    },
    append(chunk) {
      terminal.write(chunk);
    },
  };
}
