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

const deps = (over: Partial<AppDeps>): AppDeps => ({
  code: null,
  openHost: host().openHost,
  applicationServerKey: async () => null,
  pollMs: 50,
  ...over,
});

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
});
