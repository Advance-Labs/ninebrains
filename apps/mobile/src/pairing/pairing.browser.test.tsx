import {
  acceptFactoryConnection,
  createInMemoryFactoryRuntime,
  fromBase64Url,
  keyFingerprint,
  randomToken,
  sha256Hex,
  toHex,
} from '@emdash/core/runtimes/factory/api';
import { memoryTransportPair } from '@emdash/wire/rpc';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { App, type AppDeps } from '../app';
import { loadDevice, saveDevice } from '../lib/store';
import { credentialFrom } from './pairing';
import '../styles';

let root: Root;
let element: HTMLDivElement;

beforeAll(async () => {
  await cdp().send('WebAuthn.enable');
  await cdp().send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
});
beforeEach(async () => {
  await saveDevice(null);
  element = document.body.appendChild(document.createElement('div'));
  root = createRoot(element);
});
afterEach(() => {
  root.unmount();
  Reflect.deleteProperty(navigator, 'standalone');
  element.remove();
  vi.restoreAllMocks();
});

function host(runtime = createInMemoryFactoryRuntime()) {
  const sent: unknown[] = [];
  const openHost: AppDeps['openHost'] = () =>
    new Promise((resolve) => {
      const pair = memoryTransportPair();
      pair.right.onMessage((message) => sent.push(message));
      const stop = pair.left.onMessage((message) => {
        stop();
        resolve({ transport: pair.left, challenge: message as never });
      });
      acceptFactoryConnection(pair.right, runtime);
    });
  return { runtime, sent, openHost };
}

/** A host that accepts any token: these cases are about what happens after `hello`. */
function accepting(applicationServerKey: () => Promise<string | null>) {
  const runtime = createInMemoryFactoryRuntime();
  vi.spyOn(runtime.push, 'applicationServerKey').mockImplementation(applicationServerKey);
  const device = { id: 'd', revokedAt: null } as never;
  vi.spyOn(runtime.devices, 'authenticatePhone').mockResolvedValue(device);
  vi.spyOn(runtime.devices, 'get').mockReturnValue(device);
  return host(runtime);
}

const deps = (over: Partial<AppDeps>): AppDeps => ({
  code: null,
  openHost: host().openHost,
  pollMs: 50,
  ...over,
});

/** iOS only: `true` in the home-screen app, `false` in a browser tab. */
const setStandalone = (value: boolean) =>
  Object.defineProperty(navigator, 'standalone', { value, configurable: true });

async function enterCode(text: string) {
  await userEvent.fill(page.getByLabelText('Pairing link or code'), text);
  await userEvent.click(page.getByRole('button', { name: 'Use this code' }));
}

describe('pairing screen', () => {
  it('registers the hash and a MAC, never the code, then waits for the desktop', async () => {
    const code = randomToken();
    const { runtime, sent, openHost } = host();
    runtime.devices.createPairing(await sha256Hex(code));
    const create = vi.spyOn(navigator.credentials, 'create');
    root.render(<App deps={deps({ code, openHost })} />);

    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect.element(page.getByText('Check the Mac shows the same number')).toBeVisible();
    await page.screenshot({ path: '../../screenshots/pairing-waiting.png' });

    const credential = (await create.mock.results[0]!.value) as PublicKeyCredential;
    const response = credential.response as AuthenticatorAttestationResponse;
    const { credentialId, publicKeyCose } = credentialFrom(
      new Uint8Array(response.getAuthenticatorData())
    );
    // The COSE key holds the same point the browser reports as SPKI.
    const point = new Uint8Array(response.getPublicKey()!).slice(-64);
    expect(toHex(publicKeyCose)).toContain(toHex(point.slice(0, 32)));
    expect(toHex(publicKeyCose)).toContain(toHex(point.slice(32)));
    await expect
      .element(page.getByText(await keyFingerprint(credentialId, publicKeyCose)))
      .toBeVisible();

    const asked = create.mock.calls[0]![0]!.publicKey!;
    expect(asked.authenticatorSelection?.userVerification).toBe('required');
    const challenge = new Uint8Array(asked.challenge as ArrayBuffer);
    expect(toHex(challenge)).toBe(await sha256Hex(`nb-pair:${code}`));

    const wire = JSON.stringify(sent);
    expect(wire).not.toContain(code);
    expect(wire).toContain(await sha256Hex(code));
    const [pending] = runtime.devices.pending();
    expect(fromBase64Url(pending!.registration.mac)).toHaveLength(32);

    runtime.devices.activate(pending!.deviceId);
    await expect.element(page.getByText('This phone is paired')).toBeVisible();
    await page.screenshot({ path: '../../screenshots/pairing-paired.png' });
    expect(await loadDevice()).toMatchObject({ deviceId: pending!.deviceId, active: true });
  });

  it('pairs from a pasted link, with nothing in the URL', async () => {
    setStandalone(true);
    const code = randomToken();
    const { runtime, openHost } = host();
    runtime.devices.createPairing(await sha256Hex(code));
    root.render(<App deps={deps({ openHost })} />);

    await enterCode('https://nb-host.test/pair');
    await expect.element(page.getByText('That is not a pairing code.')).toBeVisible();
    await enterCode(`https://nb-host.test/pair#${code}`);
    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect.element(page.getByText('Check the Mac shows the same number')).toBeVisible();

    runtime.devices.activate(runtime.devices.pending()[0]!.deviceId);
    await expect.element(page.getByText('This phone is paired')).toBeVisible();
  });

  it('takes another code after the host refused one', async () => {
    const code = randomToken();
    const { runtime, openHost } = host();
    runtime.devices.createPairing(await sha256Hex(code));
    root.render(<App deps={deps({ code: randomToken(), openHost })} />);
    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect.element(page.getByRole('alert')).toHaveTextContent('Scan a new code');
    await enterCode(code);
    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect.element(page.getByText('Check the Mac shows the same number')).toBeVisible();
  });

  it.each([true, false])('lets a revoked phone pair again (active: %s)', async (active) => {
    await saveDevice({ deviceId: 'd', token: 'revoked', fingerprint: '123 456', active });
    root.render(<App deps={deps({})} />);
    await enterCode(randomToken());
    await expect.element(page.getByRole('button', { name: 'Set up with Face ID' })).toBeVisible();
  });

  it('sends an iPhone browser tab to the installed app, with the code to paste', async () => {
    setStandalone(false);
    const code = randomToken();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    root.render(<App deps={deps({ code })} />);
    await expect.element(page.getByText('Add to Home Screen')).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: 'Set up with Face ID' }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole('button', { name: 'Copy pairing code' }));
    expect(writeText).toHaveBeenCalledWith(code);
    await expect.element(page.getByText('Copied')).toBeVisible();
    await page.screenshot({ path: '../../screenshots/install-first.png' });
  });

  it('shows the code itself when it cannot be copied', async () => {
    setStandalone(false);
    const code = randomToken();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    root.render(<App deps={deps({ code })} />);
    await userEvent.click(page.getByRole('button', { name: 'Copy pairing code' }));
    await expect.element(page.getByText(code)).toBeVisible();
  });

  it('asks for the QR code without one', async () => {
    root.render(<App deps={deps({})} />);
    await expect.element(page.getByText('Scan the pairing code shown on the Mac')).toBeVisible();
    await page.screenshot({ path: '../../screenshots/unpaired.png' });
  });

  it('says so when the host cannot be reached', async () => {
    await saveDevice({ deviceId: 'd', token: 't', fingerprint: '123 456', active: true });
    const openHost = () => Promise.reject(new Error('down'));
    root.render(<App deps={deps({ openHost })} />);
    await expect.element(page.getByText("Can't reach nb-host: is Tailscale on?")).toBeVisible();
    await page.screenshot({ path: '../../screenshots/offline.png' });
  });

  it('says so when the host cannot be reached while pairing', async () => {
    const openHost = () => Promise.reject(new Error('down'));
    root.render(<App deps={deps({ code: randomToken(), openHost })} />);
    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent("Can't reach nb-host: is Tailscale on?");
  });

  it('says so when the code is refused', async () => {
    root.render(<App deps={deps({ code: randomToken() })} />);
    await userEvent.click(page.getByRole('button', { name: 'Set up with Face ID' }));
    await expect.element(page.getByRole('alert')).toHaveTextContent('Scan a new code');
    expect(await loadDevice()).toBeNull();
  });

  it('stays connected on one socket when push setup fails', async () => {
    await saveDevice({ deviceId: 'd', token: 't', fingerprint: '123 456', active: true });
    const { openHost } = accepting(() => Promise.reject(new Error('no key')));
    const opened = vi.fn(openHost);
    root.render(<App deps={deps({ openHost: opened })} />);

    await expect.element(page.getByRole('alert')).toHaveTextContent('notifications');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect.element(page.getByText('This phone is paired')).toBeVisible();
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('keeps the notifications button until the host takes the subscription', async () => {
    await saveDevice({ deviceId: 'd', token: 't', fingerprint: '123 456', active: true });
    vi.spyOn(Notification, 'permission', 'get').mockReturnValue('granted');
    const subscription = {
      toJSON: () => ({ endpoint: 'https://not-a-push-service.test/x', keys: {} }),
    };
    const subscribe = vi.fn(async (_options: PushSubscriptionOptionsInit) => subscription);
    vi.spyOn(navigator.serviceWorker, 'ready', 'get').mockReturnValue(
      Promise.resolve({
        pushManager: { getSubscription: async () => null, subscribe },
      } as unknown as ServiceWorkerRegistration)
    );
    const { openHost } = accepting(async () => 'BAAA');
    root.render(<App deps={deps({ openHost })} />);

    const button = page.getByRole('button', { name: 'Turn on notifications' });
    await expect.element(button).toBeVisible();
    // The key is the one the host gives a paired phone.
    expect(subscribe.mock.calls[0]![0].applicationServerKey).toEqual(new Uint8Array([4, 0, 0]));
    await userEvent.click(button);
    await expect.element(page.getByRole('alert')).toHaveTextContent('notifications');
    await expect.element(button).toBeVisible();
    await expect.element(page.getByText('This phone is paired')).toBeVisible();
  });
});
