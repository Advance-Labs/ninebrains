import { Button, Heading, Spinner, Text } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import { hello, type OpenHost } from './lib/host';
import { ensurePush } from './lib/push';
import { loadDevice, saveDevice, type StoredDevice } from './lib/store';
import { createRegistration } from './pairing/pairing';

export interface AppDeps {
  /** From the URL fragment, already cleared from the address bar. */
  code: string | null;
  openHost: OpenHost;
  /** `null` until the host offers one. */
  applicationServerKey: () => Promise<string | null>;
  pollMs?: number;
}

const UNREACHABLE = "Can't reach nb-host: is Tailscale on?";

type PhoneWire = Extract<Awaited<ReturnType<typeof hello>>, { refused: false }>['wire'];
type Link = 'connecting' | 'online' | 'refused' | 'unreachable';

export function App({ deps }: { deps: AppDeps }) {
  const [device, setDevice] = useState<StoredDevice | null>();
  const [code, setCode] = useState(deps.code);

  useEffect(() => {
    void loadDevice().then(setDevice);
  }, []);

  if (device === undefined) return <Spinner />;
  // A fresh code replaces whatever this phone had.
  if (code) {
    return (
      <Pair
        code={code}
        deps={deps}
        onRegistered={(next) => {
          setDevice(next);
          setCode(null);
        }}
      />
    );
  }
  if (!device) {
    return (
      <Screen title="Pair this phone">
        <Text>Scan the pairing code shown on the Mac, in Settings, Machines.</Text>
      </Screen>
    );
  }
  return <Paired device={device} deps={deps} onActive={setDevice} />;
}

function Screen({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main>
      <Heading level={1}>{title}</Heading>
      {children}
    </main>
  );
}

function Pair({
  code,
  deps,
  onRegistered,
}: {
  code: string;
  deps: AppDeps;
  onRegistered: (device: StoredDevice) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function pair() {
    setBusy(true);
    setError(undefined);
    try {
      const { registration, fingerprint } = await createRegistration(code, 'Phone');
      const link = await hello(deps.openHost, { role: 'none' }).catch(() => {
        throw new Error(UNREACHABLE);
      });
      if (link.refused) throw new Error('The host refused the connection.');
      const result = await link.wire.devices.register(registration);
      link.transport.close?.();
      if (!result.success) {
        throw new Error(
          result.error.type === 'pairing_voided'
            ? 'Someone else used this pairing code. Scan a new code on the Mac.'
            : 'The host refused this code. Scan a new code on the Mac.'
        );
      }
      const device = { ...result.data, fingerprint, active: false };
      await saveDevice(device);
      onRegistered(device);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pairing failed.');
      setBusy(false);
    }
  }

  return (
    <Screen title="Pair this phone">
      <Button onClick={() => void pair()} disabled={busy}>
        Set up with Face ID
      </Button>
      {error && (
        <p role="alert">
          <Text>{error}</Text>
        </p>
      )}
    </Screen>
  );
}

function Paired({
  device,
  deps,
  onActive,
}: {
  device: StoredDevice;
  deps: AppDeps;
  onActive: (device: StoredDevice) => void;
}) {
  const [link, setLink] = useState<Link>('connecting');
  const [notify, setNotify] = useState<() => Promise<void>>();
  const [pushFailed, setPushFailed] = useState(false);

  // Until the desktop activates the token the host closes every hello, so keep asking.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let close: (() => void) | undefined;
    const retry = () => {
      // One socket and one pending retry, however many failures report the same loss.
      const stale = close;
      close = undefined;
      stale?.();
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(() => void attempt(), deps.pollMs ?? 3000);
    };
    // A push failure is not a lost link: nothing here touches `link` or retries.
    async function setUpPush(wire: PhoneWire) {
      try {
        const key = await deps.applicationServerKey();
        if (!key || !('PushManager' in window)) return;
        const subscribe = async () => {
          try {
            // Asking needs a tap; once granted, resubscribing does not.
            if (
              Notification.permission !== 'granted' &&
              (await Notification.requestPermission()) !== 'granted'
            ) {
              return;
            }
            const { pushManager } = await navigator.serviceWorker.ready;
            const subscription = await ensurePush(pushManager, key);
            const saved = await wire.devices.setPushSubscription(subscription);
            if (!saved.success) throw new Error(saved.error.type);
            setNotify(undefined);
            setPushFailed(false);
          } catch {
            setPushFailed(true);
            setNotify(() => subscribe);
          }
        };
        if (Notification.permission === 'granted') await subscribe();
        else if (Notification.permission === 'default') setNotify(() => subscribe);
      } catch {
        setPushFailed(true);
      }
    }
    async function attempt() {
      try {
        const result = await hello(deps.openHost, { role: 'phone', deviceToken: device.token });
        if (stopped) return void (!result.refused && result.transport.close?.());
        if (result.refused) {
          setLink('refused');
          return retry();
        }
        const { wire, transport } = result;
        close = () => transport.close?.();
        transport.onDisconnect?.(() => {
          if (stopped) return;
          setLink('unreachable');
          retry();
        });
        if (!device.active) {
          const active = { ...device, active: true };
          await saveDevice(active);
          onActive(active);
        }
        setLink('online');
        await setUpPush(wire);
      } catch {
        setLink('unreachable');
        retry();
      }
    }
    void attempt();
    return () => {
      stopped = true;
      clearTimeout(timer);
      close?.();
    };
    // A change of `active` alone must not reconnect.
  }, [device.token, deps]); // oxlint-disable-line react-hooks/exhaustive-deps

  const banner = link === 'unreachable' && (
    <p role="alert">
      <Text>{UNREACHABLE}</Text>
    </p>
  );

  if (!device.active) {
    return (
      <Screen title="Almost paired">
        {banner}
        <Text>Check the Mac shows the same number</Text>
        <p className="fingerprint">{device.fingerprint}</p>
        <Spinner />
      </Screen>
    );
  }
  return (
    <Screen title="Ninebrains">
      {banner}
      {link === 'refused' && (
        <p role="alert">
          <Text>This phone is no longer paired. Scan a new code on the Mac.</Text>
        </p>
      )}
      {link === 'connecting' && <Spinner />}
      {link === 'online' && <Text>This phone is paired</Text>}
      {pushFailed && (
        <p role="alert">
          <Text>Could not turn on notifications.</Text>
        </p>
      )}
      {notify && <Button onClick={() => void notify()}>Turn on notifications</Button>}
    </Screen>
  );
}
