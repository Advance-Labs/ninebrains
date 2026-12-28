import '@emdash/ui/style.css';
import { err, ok } from '@emdash/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  factoryHostContract,
  factoryHostDomain,
  type FactoryHostOverview,
  type PairPhoneProgress,
} from '@core/features/machines/api/factory-host';
import { DevicesPanel } from '@core/features/machines/browser/devices/devices-panel';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';
import { seedSliceWire } from '@core/primitives/wire/browser/testing';

// Writes docs/screenshots/devices-*.png. Opt-in, so ordinary runs never touch tracked files. The
// CSS is precompiled into __generated__/devices-tailwind.css first (features/planner/README.md).
import.meta.glob('./__generated__/devices-tailwind.css', { eager: true });
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));

const SHOTS = '../../../../../../docs/screenshots';
const MINUTE = 60_000;
const phone = { role: 'phone', thisDesktop: false, repair: false } as const;

const connected = (): FactoryHostOverview => ({
  attachment: { machineId: 'm1', gatewayUrl: 'https://factory.example.ts.net' },
  connection: 'connected',
  desktopKey: 'k3y0fTh1sDesktop',
  host: { version: '0.2.0', apiVersion: '1.0' },
  push: { consecutiveFailures: 0 },
  devices: [
    {
      ...{ id: 'd', role: 'desktop', label: 'MacBook', lastSeenAt: Date.now() },
      ...{ thisDesktop: true, push: null, repair: false },
    },
    {
      ...{ ...phone, id: 'p1', label: 'iPhone', lastSeenAt: Date.now() - 4 * MINUTE },
      push: { subscribed: true, lastAckAt: Date.now() - 90 * MINUTE },
    },
    {
      ...{ ...phone, id: 'p2', label: 'Old phone', lastSeenAt: Date.now() - 9_000 * MINUTE },
      ...{ push: { subscribed: false, lastAckAt: null }, repair: true },
    },
  ],
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe.skipIf(!import.meta.env.VITE_DEVICES_SCREENSHOTS)('devices screenshots', () => {
  let overview: FactoryHostOverview;
  let step: PairPhoneProgress;
  let handle: { dispose(): Promise<void> };
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    overview = connected();
    handle = seedSliceWire(factoryHostDomain, factoryHostContract, {
      overview: async () => ok(overview),
      setGateway: async () => ok(),
      detach: async () => ok(),
      revokeDevice: async () => ok(),
      pairPhone: {
        run: (
          _input: object,
          context: { progress: (at: PairPhoneProgress) => void; signal: AbortSignal }
        ) => {
          setTimeout(() => context.progress(step), 50); // as in the app: after a person confirms
          return new Promise((resolve) =>
            context.signal.addEventListener('abort', () => resolve(err({ type: 'cancelled' })))
          );
        },
      },
    });
    document.body.style.margin = '0';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    await handle.dispose();
  });

  async function shoot(name: string, width: number, pairing?: PairPhoneProgress) {
    await page.viewport(width, 900);
    document.documentElement.className = 'emlight';
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider theme="emlight" onThemeChange={vi.fn()}>
            <div className="emlight min-h-screen bg-background p-6 text-foreground">
              <div className="mx-auto flex max-w-3xl flex-col gap-6">
                <DevicesPanel machineId="m1" machineName={() => undefined} />
              </div>
            </div>
          </ThemeProvider>
        </QueryClientProvider>
      )
    );
    await vi.waitFor(() => {
      if (!host.textContent?.includes('Pair a phone')) throw new Error('not rendered');
    });
    if (pairing) {
      step = pairing;
      const button = [...host.querySelectorAll('button')].find(
        (b) => b.textContent === 'Pair a phone'
      )!;
      await act(async () => button.click());
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` });
  }

  it.each([1440, 390])('at %i', async (width) => {
    await shoot('devices', width);
  });
  it.each([1440, 390])('pairing, at %i', async (width) => {
    const expiresAt = Date.now() + 10 * MINUTE;
    await shoot('devices-pairing', width, {
      ...{ step: 'code', url: 'https://factory.example.ts.net/pair#example-code', expiresAt },
    });
  });
  it.each([1440, 390])('digits, at %i', async (width) => {
    await shoot('devices-digits', width, { step: 'confirm', fingerprint: '045 488' });
  });
  it.each([1440, 390])('gateway off, at %i', async (width) => {
    overview = { ...overview, connection: 'unreachable', host: null, push: null, devices: [] };
    await shoot('devices-gateway-off', width);
  });
});
