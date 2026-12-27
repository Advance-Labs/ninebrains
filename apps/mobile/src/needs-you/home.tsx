/** What a connected phone shows: counts, then everything else behind one Face ID (R3-8). */
import { Button, Text } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type { PhoneSession } from '../lib/host';
import { useLive } from '../lib/live';
import { prove } from '../lib/passkey';
import type { StoredDevice } from '../lib/store';
import { NeedsYou, type Answered } from './needs-you';

const GROUPS = [
  ['needs_you', 'Need you'],
  ['ready_for_review', 'Ready for review'],
  ['working', 'Working'],
  ['done', 'Done'],
] as const;

/** One per connection, so a lost connection locks it: the host ends one when its 15 minutes end. */
export function Home({
  session: { wire, uvChallenge },
  device,
  answered,
}: {
  session: PhoneSession;
  device: StoredDevice;
  answered: Answered;
}) {
  const counts = useLive(wire.fleet.counts)?.value;
  const [state, setState] = useState<'locked' | 'asking' | 'failed' | 'open'>('locked');

  async function unlock() {
    setState('asking');
    try {
      const assertion = await prove(uvChallenge, device.credentialId);
      setState((await wire.auth.uv({ assertion })).success ? 'open' : 'failed');
    } catch {
      setState('failed');
    }
  }

  if (state === 'open') return <NeedsYou wire={wire} device={device} answered={answered} />;
  return (
    <>
      <dl className="counts">
        {GROUPS.map(([group, label]) => (
          <div key={group}>
            <dt>{label}</dt>
            <dd>{counts?.[group] ?? '–'}</dd>
          </div>
        ))}
      </dl>
      <Button variant="primary" disabled={state === 'asking'} onClick={() => void unlock()}>
        Unlock with Face ID
      </Button>
      {state === 'failed' && (
        <p role="alert">
          <Text>Face ID did not unlock this phone. Try again.</Text>
        </p>
      )}
    </>
  );
}
