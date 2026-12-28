/**
 * Composes the factory from one service per owner folder and keeps the live models current. The
 * node composition root and the in-memory runtime both build on this.
 */
import { err } from '@emdash/shared';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import type { LeasedLiveModelProvider } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { factoryContract } from './contract';
import type { DigestItem } from './events';
import type { MonitorStatus } from './monitor';
import type { AuditLog, PushSender, SecretStore, TriageModel, GitHubAppTokenMinter } from './ports';
import type {
  DeliveryService,
  DeviceService,
  DraftService,
  EscalationService,
  FleetService,
  HeartbeatService,
  HostConfig,
  HostDeps,
  MonitorService,
  ProposalService,
  ServiceDeps,
  Verifier,
} from './services';

export const HEARTBEAT_INTERVAL_MS = 30_000;

export interface FactoryParts {
  audit: (deps: HostDeps) => AuditLog;
  push: (deps: HostDeps & { secrets: SecretStore }) => PushSender;
  secrets: (deps: HostDeps) => SecretStore;
  tokenMinter: (deps: HostDeps) => GitHubAppTokenMinter;
  triage: (deps: HostDeps) => TriageModel;
  verifier: (deps: HostDeps) => Verifier;
  escalations: (
    deps: ServiceDeps & { onDigest(item: Omit<DigestItem, 'id' | 'at'>): void }
  ) => EscalationService;
  devices: (deps: ServiceDeps & { verifier: Verifier }) => DeviceService;
  fleet: (
    deps: ServiceDeps & {
      escalations: EscalationService;
      /** The monitor is composed later: only call this after composition. */
      monitorStatus?: () => MonitorStatus;
    }
  ) => FleetService;
  heartbeat: (
    deps: ServiceDeps & {
      escalations: EscalationService;
      fleet: FleetService;
      devices: DeviceService;
      secrets: SecretStore;
      /** The monitor is composed later: only call this after composition. */
      monitorStatus: () => MonitorStatus;
    }
  ) => HeartbeatService;
  delivery: (
    deps: ServiceDeps & {
      escalations: EscalationService;
      fleet: FleetService;
      devices: DeviceService;
      push: PushSender;
    }
  ) => DeliveryService;
  monitor: (
    deps: ServiceDeps & {
      heartbeat: HeartbeatService;
      escalations: EscalationService;
      fleet: FleetService;
      secrets: SecretStore;
      tokenMinter: GitHubAppTokenMinter;
      proposals: ProposalService;
      triage: TriageModel;
    }
  ) => MonitorService;
  proposals: (deps: ServiceDeps) => ProposalService;
  drafts: (
    deps: ServiceDeps & {
      escalations: EscalationService;
      fleet: FleetService;
      secrets: SecretStore;
      tokenMinter: GitHubAppTokenMinter;
      triage: TriageModel;
      monitor: MonitorService;
    }
  ) => DraftService;
}

export type FactoryRuntime = ReturnType<typeof composeFactoryRuntime>;

export function composeFactoryRuntime(
  parts: FactoryParts,
  { clock = systemClock, config = { stateDir: '' } }: { clock?: Clock; config?: HostConfig } = {}
) {
  const host = { clock, config };
  const audit = parts.audit(host);
  const base = { ...host, audit };
  const secrets = parts.secrets(host);
  const push = parts.push({ ...host, secrets });
  const tokenMinter = parts.tokenMinter(host);
  const triage = parts.triage(host);
  const verifier = parts.verifier(host);
  const escalations = parts.escalations({ ...base, onDigest: (item) => fleet.addDigest(item) });
  const fleet: FleetService = parts.fleet({
    ...base,
    escalations,
    monitorStatus: () => monitor.status(),
  });
  const devices = parts.devices({ ...base, verifier });
  const heartbeat: HeartbeatService = parts.heartbeat({
    ...base,
    escalations,
    fleet,
    devices,
    secrets,
    monitorStatus: () => monitor.status(),
  });
  const guardedPush = guardPush(push, heartbeat);
  const guardedMinter = guardMinter(tokenMinter, heartbeat);
  const delivery = parts.delivery({ ...base, escalations, fleet, devices, push: guardedPush });
  const proposals = parts.proposals(base);
  const sources = parts.monitor({
    ...base,
    heartbeat,
    escalations,
    fleet,
    secrets,
    tokenMinter: guardedMinter,
    proposals,
    triage,
  });
  // Delivery sends the pushes, so it reports them.
  const monitor: MonitorService = {
    ...sources,
    status: () => ({ ...sources.status(), push: delivery.stats() }),
  };
  const drafts = parts.drafts({
    ...base,
    escalations,
    fleet,
    secrets,
    tokenMinter: guardedMinter,
    triage,
    monitor,
  });

  const disposables: Array<() => unknown> = [];
  const model = <Def extends LiveModel, T>(def: Def, read: () => T) => {
    const value = cell<T>(read());
    const host = expose(def, { value: () => value } as never, {
      publish: { value: 'diff' } as never,
    }) as LeasedLiveModelProvider<Def>;
    disposables.push(() => host.dispose());
    return { host, refresh: () => void value.set(read()) };
  };

  const list = model(factoryContract.escalations.list, () => escalations.list());
  const rows = model(factoryContract.fleet.rows, () => fleet.rows());
  const counts = model(factoryContract.fleet.counts, () => fleet.counts());
  const beat = model(factoryContract.heartbeat, () => heartbeat.current());
  const pending = model(factoryContract.devices.pending, () => devices.pending());
  const verdicts = new Map<string, ReturnType<typeof model>>();
  const verdictsFor = (deviceId: string) => {
    let entry = verdicts.get(deviceId);
    if (!entry) {
      entry = model(factoryContract.escalations.verdicts, () => escalations.verdicts(deviceId));
      verdicts.set(deviceId, entry);
    }
    return entry.host as LeasedLiveModelProvider<typeof factoryContract.escalations.verdicts>;
  };

  const refreshFleet = () => {
    rows.refresh();
    counts.refresh();
  };
  // A sweep inside a read can emit again; one refresh pass covers it.
  let refreshing = false;
  const onEscalations = () => {
    if (refreshing) return;
    refreshing = true;
    try {
      list.refresh();
      refreshFleet();
      for (const entry of verdicts.values()) entry.refresh();
    } finally {
      refreshing = false;
    }
  };
  disposables.push(
    escalations.onChange(onEscalations),
    fleet.onChange(refreshFleet),
    devices.onChange(() => pending.refresh()),
    heartbeat.onChange(() => beat.refresh())
  );

  let timer: TimerHandle | undefined;
  const tick = () => {
    escalations.sweep();
    fleet.tick?.();
    refreshFleet(); // staleness is a function of time
    beat.refresh();
  };
  const schedule = () => {
    timer = clock.schedule(
      HEARTBEAT_INTERVAL_MS,
      () => {
        tick();
        schedule();
      },
      { unref: true }
    );
  };
  schedule();

  return {
    clock,
    audit,
    push: guardedPush,
    secrets,
    tokenMinter: guardedMinter,
    triage,
    verifier,
    escalations,
    fleet,
    devices,
    heartbeat,
    delivery,
    monitor,
    proposals,
    drafts,
    live: { list, rows, counts, beat, pending, verdictsFor },
    tick,
    async dispose() {
      timer?.dispose();
      // Producers first, then the stores they write to.
      for (const service of [monitor, heartbeat, delivery, drafts, proposals, triage]) {
        await service.dispose?.();
      }
      for (const store of [fleet, devices, escalations]) await store.dispose?.();
      for (const dispose of disposables) await dispose();
    },
  };
}

/** Pause stops every push, a refused VAPID key is a host alarm, and a delivered test is owed an ack. */
function guardPush(push: PushSender, heartbeat: HeartbeatService): PushSender {
  return {
    applicationServerKey: () => push.applicationServerKey(),
    async send(sub, payload, options) {
      // `network` leaves the item waiting, so it goes out after Resume.
      // The ack can arrive before the send resolves, so the time is taken first.
      const { paused, hostTime } = heartbeat.current();
      if (paused) return err('network' as const);
      const result = await push.send(sub, payload, options);
      if (result.success || result.error === 'rejected') {
        heartbeat.noteCredential('vapid-private.jwk', !result.success);
      }
      if (result.success && payload.kind === 'test') heartbeat.noteTestPush(sub, hostTime);
      return result;
    },
  };
}

function guardMinter(
  minter: GitHubAppTokenMinter,
  heartbeat: HeartbeatService
): GitHubAppTokenMinter {
  return {
    async mint(repo, permissions) {
      const result = await minter.mint(repo, permissions);
      if (result.success || result.error === 'auth') {
        heartbeat.noteCredential('github-sentinel-app.pem', !result.success);
      }
      return result;
    },
  };
}

type LiveModel = Parameters<typeof expose>[0];
