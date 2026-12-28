import { err } from '@emdash/shared';
import type { ContractImpl } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import {
  missionControlContract,
  type GateLease,
  type HostError,
  type HostState,
} from '../api/contract';

type Impl = ContractImpl<typeof missionControlContract>;

type Handlers = Required<Omit<Impl, 'host' | 'gateLeases' | symbol>>;

/** Every handler is there, and needs only its input. */
export type MissionControlWireService = {
  state: Cell<HostState | null>;
  leases: Cell<GateLease[]>;
} & {
  [Name in keyof Handlers]: (input: Parameters<Handlers[Name]>[0]) => ReturnType<Handlers[Name]>;
};

const unavailable = async () =>
  err<HostError>({ type: 'unavailable', message: 'The factory is off.' });

/** With `FACTORY_ENABLED` off there is no service: no host state, and every call is refused. */
export function createMissionControlWireController(
  service: MissionControlWireService | undefined
): { impl: Impl; dispose(): Promise<void> } {
  const host = expose(missionControlContract.host, {
    state: service?.state ?? cell<HostState | null>(null),
  });
  const gateLeases = expose(missionControlContract.gateLeases, {
    leases: service?.leases ?? cell<GateLease[]>([]),
  });
  const { answer, pause, resume, stats, settings, saveCaps, saveMonitor } = service ?? {
    answer: unavailable,
    pause: unavailable,
    resume: unavailable,
    stats: unavailable,
    settings: unavailable,
    saveCaps: unavailable,
    saveMonitor: unavailable,
  };
  return {
    impl: { host, gateLeases, answer, pause, resume, stats, settings, saveCaps, saveMonitor },
    dispose: async () => {
      await Promise.all([host.dispose(), gateLeases.dispose()]);
    },
  };
}
