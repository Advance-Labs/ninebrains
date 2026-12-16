import { Button } from '@emdash/ui/react/primitives';
import { Keyboard } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';

/** Shown while another computer controls this terminal, whether or not it is typing. */
export const SessionControlBar = observer(function SessionControlBar({
  control,
  onTaken,
}: {
  control: SessionControl;
  onTaken: () => void;
}) {
  const label = control.controllerLabel;
  if (label === null) return null;

  const takeOver = async () => {
    if (await control.takeControl()) onTaken();
  };

  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-end gap-2 px-2 py-1 text-xs text-foreground-muted"
    >
      <Keyboard className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{label} is in control</span>
      <Button
        size="xs"
        variant="secondary"
        disabled={control.takingControl}
        onClick={() => void takeOver()}
      >
        Take over
      </Button>
    </div>
  );
});
