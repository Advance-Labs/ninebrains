import { Button } from '@emdash/ui/react/primitives';
import { Keyboard } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import type { ReactNode } from 'react';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';

/**
 * Shown while another computer controls this terminal, whether or not it is typing, and while it
 * cannot be found out who does.
 */
export const SessionControlBar = observer(function SessionControlBar({
  control,
  onTaken,
}: {
  control: SessionControl;
  onTaken: () => void;
}) {
  const label = control.controllerLabel;
  if (control.cannotTell) {
    return (
      <Bar text="Cannot tell which computer is in control. Typing is paused.">
        <Button size="xs" variant="secondary" onClick={() => control.retryControl()}>
          Retry
        </Button>
      </Bar>
    );
  }
  if (label === null) return null;

  const takeOver = async () => {
    if (await control.takeControl()) onTaken();
  };

  return (
    <Bar text={`${label} is in control`}>
      <Button
        size="xs"
        variant="secondary"
        disabled={control.takingControl}
        onClick={() => void takeOver()}
      >
        Take over
      </Button>
    </Bar>
  );
});

function Bar({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-end gap-2 px-2 py-1 text-xs text-foreground-muted"
    >
      <Keyboard className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{text}</span>
      {children}
    </div>
  );
}
