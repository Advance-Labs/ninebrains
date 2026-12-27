import { Button, Field, Heading, Input, Spinner, Text } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import { Home } from './fleet/home';
import { hello, type OpenHost, type PhoneSession, type PhoneWire } from './lib/host';
import { ensurePush } from './lib/push';
import { loadDevice, saveDevice, type StoredDevice } from './lib/store';
import type { Answered } from './needs-you/needs-you';
import { createRegistration, parsePairingCode } from './pairing/pairing';

export interface AppDeps {
  /** From the URL fragment, already cleared from the address bar. */
  code: string | null;
  openHost: OpenHost;
  pollMs?: number;
  /** How long a connected host may say nothing before it counts as offline. */
  silentMs?: number;
}

const UNREACHABLE = "Can't reach nb-host: is Tailscale on?";

/**
 * iOS gives a home-screen app its own storage and allows push only there, so a phone paired in a
 * browser tab would never notify. `standalone` exists on iOS only, in every browser.
 */
const inIosBrowserTab = () =>
  (navigator as Navigator & { standalone?: boolean }).standalone === false;

type Link = 'connecting' | 'online' | 'refused' | 'unreachable';

export function App({ deps }: { deps: AppDeps }) {
  const [device, setDevice] = useState<StoredDevice | null>();
  const [code, setCode] = useState(deps.code);

  useEffect(() => {
    void loadDevice().then(setDevice);
  }, []);

  if (device === undefined) return <Spinner />;
  if ((code || !device) && inIosBrowserTab()) return <InstallFirst code={code} />;
  // A fresh code replaces whatever this phone had.
  if (code) {
    return (
      <Pair
        key={code}
        code={code}
        deps={deps}
        onCode={setCode}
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
        <CodeForm onCode={setCode} />
      </Screen>
    );
  }
  return <Paired device={device} deps={deps} onActive={setDevice} onCode={setCode} />;
}

function Screen({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main>
      <Heading level={1}>{title}</Heading>
      {children}
    </main>
  );
}

function InstallFirst({ code }: { code: string | null }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false)
    );
  return (
    <Screen title="Install the app first">
      <Text>An iPhone only gets notifications in the installed app, so pair from inside it.</Text>
      <ol>
        <li>
          {code ? (
            <Button onClick={() => void copy(code)}>Copy pairing code</Button>
          ) : (
            <Text>To copy the pairing code, scan it on the Mac again.</Text>
          )}
          {copied && (
            <p role="status">
              <Text>Copied</Text>
            </p>
          )}
          {copied === false && (
            <p role="alert">
              <Text>Could not copy. Select the code instead:</Text> <code>{code}</code>
            </p>
          )}
        </li>
        <li>
          <Text>
            Tap Share, then <strong>Add to Home Screen</strong>.
          </Text>
        </li>
        <li>
          <Text>Open Ninebrains from the Home Screen and paste the code.</Text>
        </li>
      </ol>
    </Screen>
  );
}

/** The way in for a code when the URL carries none, as in the installed app. */
function CodeForm({ onCode }: { onCode: (code: string) => void }) {
  const [invalid, setInvalid] = useState(false);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const code = parsePairingCode(String(new FormData(event.currentTarget).get('code')));
        setInvalid(!code);
        if (code) onCode(code);
      }}
    >
      <Field.Root invalid={invalid}>
        <Field.Label>Pairing link or code</Field.Label>
        <Input
          name="code"
          className="code-input"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <Field.Description>
          If scanning opened the browser, copy the code there and paste it here.
        </Field.Description>
        {invalid && <Field.Error match>That is not a pairing code.</Field.Error>}
      </Field.Root>
      <Button type="submit" variant="primary">
        Use this code
      </Button>
    </form>
  );
}

function Pair({
  code,
  deps,
  onCode,
  onRegistered,
}: {
  code: string;
  deps: AppDeps;
  onCode: (code: string) => void;
  onRegistered: (device: StoredDevice) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function pair() {
    setBusy(true);
    setError(undefined);
    try {
      const { registration, ...passkey } = await createRegistration(code, 'Phone');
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
      const device = { ...result.data, ...passkey, active: false };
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
        <>
          <p role="alert">
            <Text>{error}</Text>
          </p>
          <CodeForm onCode={onCode} />
        </>
      )}
    </Screen>
  );
}

function Paired({
  device,
  deps,
  onActive,
  onCode,
}: {
  device: StoredDevice;
  deps: AppDeps;
  onActive: (device: StoredDevice) => void;
  onCode: (code: string) => void;
}) {
  const [link, setLink] = useState<Link>('connecting');
  const [session, setSession] = useState<PhoneSession>();
  const [answered] = useState<Answered>(() => new Map());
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
        const answer = await wire.devices.pushKey();
        if (!answer.success) throw new Error(answer.error.type);
        const key = answer.data.applicationServerKey;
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
          // Not yet unreachable: the host also ends the connection when the Face ID session ends.
          setSession(undefined);
          setLink('connecting');
          retry();
        });
        if (!device.active) {
          const active = { ...device, active: true };
          await saveDevice(active);
          onActive(active);
        }
        setSession(result);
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
        <CodeForm onCode={onCode} />
      </Screen>
    );
  }
  return (
    <Screen title="Ninebrains">
      {banner}
      {link === 'refused' && (
        <>
          <p role="alert">
            <Text>This phone is no longer paired. Scan a new code on the Mac.</Text>
          </p>
          <CodeForm onCode={onCode} />
        </>
      )}
      {link === 'connecting' && <Spinner />}
      {session && (
        <Home session={session} device={device} answered={answered} silentMs={deps.silentMs} />
      )}
      {pushFailed && (
        <p role="alert">
          <Text>Could not turn on notifications.</Text>
        </p>
      )}
      {notify && <Button onClick={() => void notify()}>Turn on notifications</Button>}
    </Screen>
  );
}
