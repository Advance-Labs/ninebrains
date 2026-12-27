/** The factory host's machine, as its health checks see it. `setup.ts` puts it behind the probes. */
const GIB = 1024 ** 3;

const healthy = () => ({
  rootFree: 100 * GIB,
  stateFree: 5 * GIB,
  tailnet: true,
  devServerActive: true,
});

export const machine = healthy();
export const resetMachine = () => void Object.assign(machine, healthy());

export const machineProbes = {
  diskFreeBytes: (path: string) => (path === '/' ? machine.rootFree : machine.stateFree),
  tailnetStatus: () =>
    machine.tailnet
      ? {
          at: Number.MAX_SAFE_INTEGER,
          backendState: 'Running',
          tagged: true,
          keyExpired: false,
          serveMappingPresent: true,
        }
      : null,
  rebootRequiredSince: () => null,
  versionsLockAt: () => null,
  devServerActive: () => machine.devServerActive,
};
