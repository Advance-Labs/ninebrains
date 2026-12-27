/**
 * Factory harness setup: the only fakes are the things a system-Node process does not have
 * (Electron, the window, the log file) and the fork flags, forced on for the test build.
 */
import { vi } from 'vitest';
import { machineProbes } from './host-machine';

const host = vi.hoisted(() => {
  const state = {
    missionControl: true,
    appFocused: false,
    resumeHandlers: new Set<() => void>(),
  };
  (globalThis as Record<string, unknown>).__factoryHarness = state;
  return state;
});

vi.mock('@core/primitives/app-identity/api/fork-flags', async (original) => ({
  ...(await original<object>()),
  get MISSION_CONTROL_ENABLED() {
    return host.missionControl;
  },
}));
vi.mock('electron', () => ({
  app: undefined,
  safeStorage: undefined,
  powerMonitor: {
    on: (_: 'resume', handler: () => void) => host.resumeHandlers.add(handler),
    off: (_: 'resume', handler: () => void) => host.resumeHandlers.delete(handler),
  },
}));
vi.mock('@main/host/window', () => ({ isAppFocused: () => host.appFocused }));
vi.mock('@main/lib/logger', () => ({
  log: { debug: () => {}, info: () => {}, warn: () => {}, error: console.error },
}));
/** Stage C: the host's own checks read this Mac's disk and tailnet, so a scenario sets them. */
vi.mock(
  '../../../../packages/core/src/runtimes/factory/node/heartbeat/probes',
  async (original) => {
    const real = await original<{ hostProbes(config: unknown): object }>();
    return { hostProbes: (config: unknown) => ({ ...real.hostProbes(config), ...machineProbes }) };
  }
);
