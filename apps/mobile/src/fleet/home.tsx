import { Alert, Button, Tabs, Text } from '@emdash/ui/react/primitives';
/**
 * What a connected phone shows: counts, Pause and the banners, then everything else behind one
 * Face ID (R3-8). One per connection, so a lost connection locks it.
 */
import type { WireTransport } from '@emdash/wire/rpc';
import { useEffect, useState } from 'react';
import type { PhoneSession } from '../lib/host';
import { useLive } from '../lib/live';
import { prove } from '../lib/passkey';
import type { StoredDevice } from '../lib/store';
import { NeedsYou, type Answered } from '../needs-you/needs-you';
import { Digest } from './digest';
import { Fleet, GROUPS } from './fleet';
import { Status } from './status';

/** Three missed heartbeats. */
const SILENT_AFTER_MS = 90_000;

/** Time since the last frame on this phone's own timers; `hostTime` is never compared to them. */
function useSilent(transport: WireTransport, silentMs: number): boolean {
  const [silent, setSilent] = useState(false);
  useEffect(() => {
    const arm = () => setTimeout(() => setSilent(true), silentMs);
    let timer = arm();
    const stop = transport.onMessage(() => {
      clearTimeout(timer);
      timer = arm();
      setSilent(false);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [transport, silentMs]);
  return silent;
}

export function Home({
  session,
  device,
  answered,
  silentMs = SILENT_AFTER_MS,
}: {
  session: PhoneSession;
  device: StoredDevice;
  answered: Answered;
  silentMs?: number;
}) {
  const { wire, transport } = session;
  const beat = useLive(wire.heartbeat)?.value;
  const silent = useSilent(transport, silentMs);
  const [unlocked, setUnlocked] = useState(false);

  return (
    <>
      {silent && (
        <Alert.Root status="destructive">
          <Alert.Title>Host offline</Alert.Title>
          <Alert.Description>Connected, but the host has gone quiet.</Alert.Description>
          <Alert.Action>
            {/* A phone that changed networks can hold a dead socket: closing it opens a new one. */}
            <Button size="sm" onClick={() => transport.close?.()}>
              Reconnect
            </Button>
          </Alert.Action>
        </Alert.Root>
      )}
      {beat?.paused ? (
        <Alert.Root status="warning">
          <Alert.Title>Factory paused</Alert.Title>
          <Alert.Description>Resume it on the Mac.</Alert.Description>
        </Alert.Root>
      ) : (
        <Pause session={session} device={device} disabled={silent} />
      )}
      {unlocked ? (
        <Tabs.Root defaultValue="needs-you" className="tabs">
          <Tabs.List>
            <Tabs.Tab value="needs-you" size="base">
              Needs you
            </Tabs.Tab>
            <Tabs.Tab value="fleet" size="base">
              Fleet
            </Tabs.Tab>
            <Tabs.Tab value="digest" size="base">
              Digest
            </Tabs.Tab>
            <Tabs.Tab value="status" size="base">
              Status
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="needs-you">
            <NeedsYou wire={wire} device={device} answered={answered} />
          </Tabs.Panel>
          <Tabs.Panel value="fleet">
            <Fleet wire={wire} hostNow={beat?.hostTime} />
          </Tabs.Panel>
          <Tabs.Panel value="digest">
            <Digest wire={wire} device={device} hostNow={beat?.hostTime} />
          </Tabs.Panel>
          <Tabs.Panel value="status">
            <Status wire={wire} hostNow={beat?.hostTime} />
          </Tabs.Panel>
        </Tabs.Root>
      ) : (
        <Locked session={session} device={device} onUnlocked={() => setUnlocked(true)} />
      )}
    </>
  );
}

function Locked({
  session: { wire, uvChallenge },
  device,
  onUnlocked,
}: {
  session: PhoneSession;
  device: StoredDevice;
  onUnlocked: () => void;
}) {
  const counts = useLive(wire.fleet.counts)?.value;
  const [state, setState] = useState<'locked' | 'asking' | 'failed'>('locked');

  async function unlock() {
    setState('asking');
    try {
      const assertion = await prove(uvChallenge, device.credentialId);
      if ((await wire.auth.uv({ assertion })).success) return onUnlocked();
    } catch {
      // Cancelled, or the connection went away: the same way out for both.
    }
    setState('failed');
  }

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

/** Needs no unlock: stopping everything must be quick, and it carries its own assertion. */
function Pause({
  session: { wire, pauseChallenge },
  device,
  disabled,
}: {
  session: PhoneSession;
  device: StoredDevice;
  disabled: boolean;
}) {
  const [state, setState] = useState<'idle' | 'asking' | 'failed'>('idle');

  async function pause() {
    setState('asking');
    try {
      const assertion = await prove(pauseChallenge, device.credentialId);
      const result = await wire.factory.pause({ reason: 'Paused from the phone', assertion });
      // The heartbeat brings the paused banner, which replaces this button.
      setState(result.success ? 'idle' : 'failed');
    } catch {
      setState('failed');
    }
  }

  return (
    <>
      <Button
        variant="destructive"
        disabled={disabled || state === 'asking'}
        onClick={() => void pause()}
      >
        Pause factory
      </Button>
      {state === 'failed' && (
        <p role="alert">
          <Text>The factory is not paused. Try again.</Text>
        </p>
      )}
    </>
  );
}
