import '@emdash/ui/style.css';
import { err, ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  factoryHostContract,
  factoryHostDomain,
  type FactoryHostOverview,
  type PairPhoneError,
  type PairPhoneProgress,
} from '@core/features/machines/api/factory-host';
import { seedSliceWire } from '@core/primitives/wire/browser/testing';
import { DevicesPanel, SERVE_COMMAND } from './devices-panel';

const confirm = vi.hoisted(() => vi.fn(async (_args: { title: string }) => ({ success: true })));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => confirm }));

const GATEWAY = 'https://nb.example.ts.net';
const EMPTY: FactoryHostOverview = {
  ...{ attachment: null, connection: 'connecting', desktopKey: null, host: null, push: null },
  devices: [],
};
const CONNECTED: FactoryHostOverview = {
  attachment: { machineId: 'm1', gatewayUrl: GATEWAY },
  connection: 'connected',
  desktopKey: 'DESKTOPKEY',
  host: { version: '0.2.0', apiVersion: '1.0' },
  push: { consecutiveFailures: 0 },
  devices: [
    {
      ...{ id: 'DESKTOPKEY', role: 'desktop', label: 'Mac', lastSeenAt: 1, thisDesktop: true },
      ...{ push: null, repair: false },
    },
    {
      ...{ id: 'p1', role: 'phone', label: 'iPhone', lastSeenAt: 1, thisDesktop: false },
      ...{ push: { subscribed: true, lastAckAt: 1 }, repair: false },
    },
  ],
};

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('Machines → Devices', () => {
  let host: HTMLDivElement;
  let root: Root;
  let handle: { dispose(): Promise<void> };
  let overview: FactoryHostOverview;
  let progress: ((step: PairPhoneProgress) => void) | undefined;
  let signal: AbortSignal | undefined;
  let outcome: ReturnType<typeof deferred<{ label: string } | PairPhoneError['type']>>;
  const setGateway = vi.fn(async (_input: { machineId: string; gatewayUrl: string }) => ok());
  const detach = vi.fn(async () => ok());
  const revokeDevice = vi.fn(async (_input: { id: string }) => ok());

  const button = (name: string) =>
    [...host.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === name
    )!;
  const click = (name: string) => act(async () => button(name).click());
  const shows = (text: string) =>
    act(async () => vi.waitFor(() => expect(host.textContent).toContain(text)));
  const qr = () => host.querySelector('svg[aria-label="Pairing code"]');

  const render = async (over: { overview?: FactoryHostOverview; hostVersion?: string } = {}) => {
    overview = over.overview ?? CONNECTED;
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <DevicesPanel
            machineId="m1"
            machineName={(id) => (id === 'm2' ? 'Zephyr' : undefined)}
            hostVersion={over.hostVersion}
          />
        </QueryClientProvider>
      )
    );
    await shows('Factory host');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    progress = undefined;
    outcome = deferred();
    handle = seedSliceWire(factoryHostDomain, factoryHostContract, {
      overview: async () => ok(overview),
      ...{ setGateway, detach, revokeDevice },
      pairPhone: {
        run: async (
          _input: object,
          context: { progress: (step: PairPhoneProgress) => void; signal: AbortSignal }
        ) => {
          ({ progress, signal } = context);
          const result = await outcome.promise;
          return typeof result === 'string' ? err({ type: result }) : ok(result);
        },
      },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    outcome.resolve('cancelled');
    await act(async () => root.unmount());
    host.remove();
    await handle.dispose();
  });

  const startPairing = async () => {
    await click('Pair a phone');
    await act(async () => vi.waitFor(() => expect(progress).toBeDefined()));
    const expiresAt = Date.now() + 600_000;
    await act(async () =>
      progress!({ step: 'code', url: `${GATEWAY}/pair#SECRETCODE`, expiresAt })
    );
    await act(async () => vi.waitFor(() => expect(qr()).not.toBeNull()));
  };

  it('saves only a new gateway address, without a trailing slash', async () => {
    await render({ overview: EMPTY });
    expect(host.textContent).not.toContain('Pair a phone');
    expect(button('Save').disabled).toBe(true);
    await userEvent.fill(host.querySelector('#factory-gateway')!, `${GATEWAY}/`);
    await click('Save');
    await vi.waitFor(() =>
      expect(setGateway.mock.calls[0]?.[0]).toEqual({ machineId: 'm1', gatewayUrl: GATEWAY })
    );
  });

  it('shows the code only as a drawing, and only until a phone answers', async () => {
    await render();
    await startPairing();
    expect(host.innerHTML).not.toContain('SECRETCODE');
    await act(async () => progress!({ step: 'checking' }));
    await shows('A phone answered');
    expect(qr()).toBeNull();
    await act(async () => progress!({ step: 'confirm', fingerprint: '045 488' }));
    await shows('045 488');
    expect(host.textContent).toContain('Does the phone show the same digits?');
    await act(async () => outcome.resolve({ label: 'iPhone' }));
    await shows('iPhone is paired');
  });

  it.each([
    ['voided', 'Someone else used this pairing code'],
    ['expired', 'The code expired'],
    ['untrusted_registration', 'That was not your phone'],
    ['presence_refused', 'Not confirmed'],
  ] as const)('drops the code and explains %s', async (type, text) => {
    await render();
    await startPairing();
    await act(async () => outcome.resolve(type));
    await shows(text);
    expect(qr()).toBeNull();
    expect(button('Pair a phone').disabled).toBe(false);
  });

  it('ends the pairing in main on Cancel and when the panel closes', async () => {
    await render();
    await startPairing();
    await click('Cancel');
    expect(qr()).toBeNull();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));

    progress = undefined;
    await startPairing();
    const second = signal;
    await act(async () => root.render(null));
    await vi.waitFor(() => expect(second?.aborted).toBe(true));
  });

  it('says what to run on the host when it is off or does not know this desktop', async () => {
    await render({ overview: { ...CONNECTED, connection: 'unreachable', host: null } });
    // As `admin`: Tailscale has no operator on the host, so only root may publish.
    expect(SERVE_COMMAND).toBe('sudo tailscale serve --bg --https=443 http://127.0.0.1:844');
    expect(host.textContent).toContain(SERVE_COMMAND);
    // For `host.env`, which is filled in before there is a host to refuse this desktop.
    expect(host.textContent).toContain('DESKTOPKEY');
    expect(button('Pair a phone').disabled).toBe(true);
    overview = { ...CONNECTED, connection: 'refused', host: null };
    await click('Detach host'); // any change reads the state again
    // Not on sudo's `secure_path`, so the whole path.
    await shows(
      'sudo /opt/ninebrains/versions/current/bin/emdash-workspace-server authorize-desktop DESKTOPKEY'
    );
  });

  it('keeps the factory off on a version mismatch, until Try again', async () => {
    const mismatch = { version: null, apiVersion: '2.0' };
    await render({ overview: { ...CONNECTED, connection: 'version_mismatch', host: mismatch } });
    expect(host.textContent).toContain('Host and desktop versions do not match');
    expect(host.textContent).toContain('factory API 2.0');
    await click('Try again');
    expect(setGateway).toHaveBeenCalledOnce();
  });

  it('says so when the host is older than the factory', async () => {
    await render({ overview: EMPTY, hostVersion: '0.1.5' });
    expect(host.textContent).toContain('This host does not support the factory');
    await render({ overview: EMPTY, hostVersion: '0.1.10' });
    expect(host.textContent).not.toContain('does not support');
  });

  it('lists devices with push health and the pair-again note, and revokes after a question', async () => {
    const [desktop, phone] = CONNECTED.devices;
    const old = { ...phone!, id: 'p2', label: 'Old phone', repair: true };
    await render({
      overview: {
        ...CONNECTED,
        push: { consecutiveFailures: 3 },
        devices: [desktop!, phone!, { ...old, push: { subscribed: false, lastAckAt: null } }],
      },
    });
    expect(host.textContent).toContain('notifications confirmed');
    expect(host.textContent).toContain('notifications off');
    expect(host.textContent).toContain('paired for another address');
    expect(host.textContent).toContain('last 3 in a row');
    expect(button('Revoke Mac')).toBeUndefined();

    confirm.mockResolvedValueOnce({ success: false });
    await click('Revoke iPhone');
    expect(revokeDevice).not.toHaveBeenCalled();
    await click('Revoke iPhone');
    await vi.waitFor(() => expect(revokeDevice.mock.calls[0]?.[0]).toEqual({ id: 'p1' }));
  });

  it('names the machine that is the factory host already, and can detach it', async () => {
    await render({
      overview: { ...CONNECTED, attachment: { machineId: 'm2', gatewayUrl: GATEWAY } },
    });
    expect(host.textContent).toContain('Zephyr is the factory host');
    expect(host.textContent).not.toContain('Pair a phone');
    await click('Detach host');
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
  });
});
