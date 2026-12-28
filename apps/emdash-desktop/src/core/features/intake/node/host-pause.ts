/**
 * The factory host's Pause on the desktop (J-05, R3-15). A phone pauses the host; the desktop reads
 * that in the heartbeat and writes its own persisted Pause record, which alone governs here. Only
 * the user's Resume clears it: no heartbeat, missing, stale or unpaused, ever does.
 */
import {
  factoryContract,
  type FactoryContract,
  type Heartbeat,
} from '@emdash/core/runtimes/factory/api';
import type { Unsubscribe } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { Contract, ContractClient } from '@emdash/wire/rpc';
import { observe, remote } from '@emdash/wire/state';
import type { FactoryPause } from '@core/features/brain/api/factory-budgets';

type FactoryApi =
  FactoryContract extends Contract<infer Definitions> ? ContractClient<Definitions> : never;

/** What intake uses of the desktop's one factory client. */
export interface HostConnection {
  api: Pick<FactoryApi, 'heartbeat' | 'proposals' | 'factory'>;
  /** Asks at this computer, once. The API it gives does not ask again; null when refused. */
  confirm(reason: string): Promise<{ api: HostConnection['api'] } | null>;
  /** After each connection the host accepted. */
  onConnected(listener: () => void): Unsubscribe;
}

export const HOST_PAUSED = 'Paused on the factory host, for example from the phone';

/** How long Resume waits for the host. Short, so a late one cannot clear a newer phone Pause. */
const RESUME_TIMEOUT_MS = 10_000;

/** `host_unanswered`: this desktop resumed, but the host may still be paused. */
export type HostResume = 'refused' | 'resumed' | 'host_unanswered';

export interface HostPauseDeps {
  host: HostConnection;
  gate: {
    load(): Promise<FactoryPause>;
    pause(source: 'host', reason: string): Promise<void>;
  };
  onError(error: unknown): void;
}

export class HostPause {
  private resuming = 0;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: HostPauseDeps) {}

  /** Follows the heartbeat. Returns the stop function. */
  start(): () => void {
    let scope: Scope | undefined;
    // A subscription that failed while the host was away does not recover, so each connection gets
    // a new one. It begins with the current heartbeat.
    const subscribe = () => {
      void scope?.dispose();
      scope = createScope({ label: 'factory-heartbeat' });
      const heartbeat = remote(factoryContract.heartbeat, this.deps.host.api.heartbeat, { scope });
      observe(
        heartbeat(undefined).states.value,
        ({ status, value }) => {
          if (status === 'live' && value) this.note(value);
        },
        { scope }
      );
    };
    subscribe();
    const unsubscribe = this.deps.host.onConnected(subscribe);
    return () => {
      unsubscribe();
      void scope?.dispose();
    };
  }

  /**
   * The desktop's Resume: one question, this desktop's record through `resumeHere`, then the host's.
   * It works with the host away; a host that is still paused pauses this desktop again when its next
   * heartbeat arrives.
   */
  async resume(reason: string, resumeHere: () => Promise<void>): Promise<HostResume> {
    const confirmed = await this.deps.host.confirm(reason);
    if (!confirmed) return 'refused';
    this.resuming += 1; // until the host has answered, its heartbeat still says paused
    try {
      await this.writing;
      await resumeHere();
      const told = await confirmed.api.factory
        .resume(undefined, { timeoutMs: RESUME_TIMEOUT_MS })
        .catch((error: unknown) => {
          this.deps.onError(error);
          return undefined;
        });
      return told?.success ? 'resumed' : 'host_unanswered';
    } finally {
      this.resuming -= 1;
    }
  }

  private note({ paused }: Heartbeat): void {
    if (!paused || this.resuming > 0) return;
    // Every heartbeat that says paused is enough, so a write that failed is tried again.
    this.writing = this.writing.then(() => this.write()).catch(this.deps.onError);
  }

  private async write(): Promise<void> {
    const { gate } = this.deps;
    const pause = await gate.load();
    if (this.resuming > 0 || (pause.paused && pause.source === 'host')) return;
    // The budget rules that already paused it stay listed.
    const reasons = pause.paused && pause.reason ? [pause.reason, HOST_PAUSED] : [HOST_PAUSED];
    await gate.pause('host', reasons.join('\n'));
  }
}
