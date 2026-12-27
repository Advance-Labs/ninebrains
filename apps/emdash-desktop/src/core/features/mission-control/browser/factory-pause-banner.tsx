/** Ninebrains: one banner for the factory's Pause, listing every tripped budget rule (J-02), and the Pause button. */
import { Alert, Button } from '@emdash/ui/react/primitives';

export function FactoryPauseBanner({
  reasons,
  onResume,
}: {
  reasons: string[];
  onResume: () => void;
}) {
  return (
    <div className="mx-auto w-full max-w-4xl px-4 pt-4" data-testid="factory-pause-banner">
      <Alert.Root status="warning">
        <Alert.Title>Factory paused</Alert.Title>
        <Alert.Description>
          <ul>
            {reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <Button size="sm" onClick={onResume}>
            Resume
          </Button>
        </Alert.Description>
      </Alert.Root>
    </div>
  );
}

/** `paused` is undefined until main has published the factory's state; nothing shows before that. */
export function FactoryPauseButton({
  paused,
  onPause,
}: {
  paused: boolean | undefined;
  onPause: () => void;
}) {
  if (paused !== false) return null;
  return (
    <Button size="sm" variant="ghost" onClick={onPause}>
      Pause factory
    </Button>
  );
}
