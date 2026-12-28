/**
 * Ninebrains: the one banner (R3-26): the factory's Pause with every tripped budget rule (J-02), and
 * what the host needs (V-05). Also the Pause button.
 */
import { Alert, Button } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type { AttentionItem } from './attention';
import { EscalationActions } from './escalation-actions';

function HostItem({ item }: { item: AttentionItem }) {
  return (
    <>
      {item.detail && <p>{item.detail}</p>}
      {item.escalation && <EscalationActions escalation={item.escalation} choiceIds={['ack']} />}
    </>
  );
}

export function FactoryPauseBanner({
  reasons,
  items = [],
  onResume,
}: {
  /** Null while this Mac is not paused. */
  reasons: string[] | null;
  items?: AttentionItem[];
  onResume: () => void;
}) {
  const [open, setOpen] = useState(false);
  const total = items.length + (reasons ? 1 : 0);
  if (total === 0) return null;
  const many = total > 1;
  const pauseList = reasons && (
    <ul>
      {reasons.map((reason) => (
        <li key={reason}>{reason}</li>
      ))}
    </ul>
  );

  return (
    <div className="mx-auto w-full max-w-4xl px-4 pt-4" data-testid="factory-pause-banner">
      <Alert.Root status="warning">
        <Alert.Title>
          {many ? `${total} things need attention` : reasons ? 'Factory paused' : items[0]!.title}
        </Alert.Title>
        <Alert.Description>
          {!many && (pauseList ?? <HostItem item={items[0]!} />)}
          {many && open && (
            <ul className="flex flex-col gap-3 py-2">
              {pauseList && (
                <li>
                  <strong>Factory paused</strong>
                  {pauseList}
                </li>
              )}
              {items.map((item) => (
                <li key={item.id} className="flex flex-col gap-1">
                  <strong>{item.title}</strong>
                  <HostItem item={item} />
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {many && (
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                {open ? 'Hide' : 'Show'}
              </Button>
            )}
            {(reasons || items.some((item) => item.resume)) && (
              <Button size="sm" onClick={onResume}>
                Resume
              </Button>
            )}
          </div>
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
