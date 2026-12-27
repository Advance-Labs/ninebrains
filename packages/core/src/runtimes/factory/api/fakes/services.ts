/** Small in-memory services: fleet and digest, heartbeat, delivery, monitor, proposals, drafts. */
import { createEmitter, err, ok } from '@emdash/shared';
import { randomToken } from '../canonical';
import { FACTORY_API_VERSION, type FleetPublish } from '../contract';
import type { DigestItem, Proposal } from '../events';
import { deriveFleetGroup, fleetGroups, type FleetRow } from '../fleet';
import { hostCapsSchema, type HostCaps, type MonitorConfig, type MonitorStatus } from '../monitor';
import type {
  DeliveryService,
  DraftService,
  EscalationService,
  FleetService,
  HeartbeatService,
  MonitorService,
  ProposalService,
  ServiceDeps,
} from '../services';

export function createInMemoryFleet({
  clock,
  escalations,
}: ServiceDeps & { escalations: EscalationService }): FleetService & {
  /** `receivedAt` is only passed when E-07 restores the last publication after a restart. */
  publish(deviceId: string, input: FleetPublish, receivedAt?: number): void;
} {
  const published = new Map<string, FleetRow>();
  const groups = new Map<string, FleetRow['group']>();
  const digest: DigestItem[] = [];
  const changes = createEmitter<void>();
  let activeAt: number | null = null;
  let publishedAt: number | null = null;

  /** Re-derived with host time and host escalations; the desktop's group is never trusted. */
  const rows = (): FleetRow[] => {
    const all = escalations.list();
    return [...published.values()].flatMap((row) => {
      const mine = all.filter(
        (e) =>
          (e.state === 'open' || e.state === 'answered') &&
          (e.subject.taskId === row.id ||
            (e.subject.jobId !== null && `job:${e.subject.jobId}` === row.id))
      );
      // No group is remembered after a host restart: seed it from the signals as of receipt.
      const asOfReceipt = () =>
        deriveFleetGroup({
          ...row.signals,
          now: row.receivedAt ?? clock.now(),
          previousGroup: null,
          receivedAt: row.receivedAt,
          escalations: [],
        })?.group ?? null;
      const derived = deriveFleetGroup({
        ...row.signals,
        now: clock.now(),
        previousGroup: groups.get(row.id) ?? asOfReceipt(),
        receivedAt: row.receivedAt,
        escalations: mine,
      });
      if (!derived) return [];
      groups.set(row.id, derived.group);
      const waiting =
        derived.signal === 'no_signal' &&
        derived.group === 'working' &&
        mine.some((e) => e.state === 'answered');
      return [
        {
          ...row,
          ...derived,
          activity: waiting ? 'answered, waiting for the desktop' : row.activity,
          escalationIds: mine.map((e) => e.id),
        },
      ];
    });
  };

  return {
    publish(deviceId: string, input: FleetPublish, receivedAt: number = clock.now()) {
      publishedAt = receivedAt;
      activeAt = receivedAt - input.idleMs;
      published.clear(); // one desktop publishes its whole fleet (v1)
      for (const row of input.rows) {
        published.set(row.id, { ...row, sourceDeviceId: deviceId, receivedAt });
      }
      changes.emit();
    },
    rows,
    counts() {
      const counts = Object.fromEntries(fleetGroups.map((group) => [group, 0])) as Record<
        FleetRow['group'],
        number
      >;
      for (const row of rows()) counts[row.group] += 1;
      return counts;
    },
    addDigest(item) {
      digest.push({ ...item, id: randomToken(16), at: clock.now() });
      changes.emit();
    },
    digest: (since) => digest.filter((item) => item.at >= since),
    desktopActiveAt: () => activeAt,
    desktopPublishedAt: () => publishedAt,
    onChange: (listener) => changes.subscribe(listener),
  };
}

export function createInMemoryHeartbeat({ clock, audit }: ServiceDeps): HeartbeatService {
  const changes = createEmitter<void>();
  let paused = false;
  const set = (next: boolean, deviceId: string, detail: string) => {
    paused = next;
    audit.append({
      at: clock.now(),
      type: next ? 'pause' : 'resume',
      deviceId,
      requestId: null,
      bindingHash: null,
      detail,
    });
    changes.emit();
  };
  return {
    current: () => ({ hostTime: clock.now(), paused, deadMan: 'unset', lastDeadManAt: null }),
    pause: (deviceId, reason) => set(true, deviceId, reason),
    resume: (deviceId) => set(false, deviceId, 'resume'),
    host: () => ({
      version: '0.0.0-fake',
      apiVersion: FACTORY_API_VERSION,
      schemaVersion: 1,
      paused,
      rebootRequiredSince: null,
      diskFreeBytes: 0,
      versionsLockAgeDays: 0,
      tailnet: 'unknown',
      devServerActive: false,
    }),
    noteCredential: () => {},
    noteTestPush: () => {},
    onChange: (listener) => changes.subscribe(listener),
  };
}

export function createInMemoryDelivery(): DeliveryService {
  let caps: HostCaps = hostCapsSchema.parse({});
  return {
    hostCaps: () => caps,
    setHostCaps: (next) => {
      caps = next;
    },
    stats: () => ({
      activeSubscriptions: 0,
      lastPushOkAt: null,
      consecutiveFailures: 0,
      pushesToday: 0,
      pushesThisWeek: 0,
    }),
    dispose: () => {},
  };
}

export function createInMemoryMonitor({
  clock,
  audit,
  heartbeat,
}: ServiceDeps & { heartbeat: HeartbeatService }): MonitorService {
  let config: MonitorConfig = { github: null, linear: null, slack: null };
  const source = (enabled: boolean): MonitorStatus['github'] => ({
    enabled,
    paused: heartbeat.current().paused,
    lastPollAt: null,
    lastOkAt: null,
    effectiveIntervalMs: 60_000,
    error: null,
    capped: false,
  });
  return {
    status: () => ({
      github: source(config.github !== null),
      linear: source(config.linear !== null),
      slack: source(config.slack !== null),
      triage: {
        runsThisHour: 0,
        usdToday: 0,
        lastOkAt: null,
        consecutiveFailures: 0,
        capped: false,
        error: null,
      },
      push: {
        activeSubscriptions: 0,
        lastPushOkAt: null,
        consecutiveFailures: 0,
        pushesToday: 0,
        pushesThisWeek: 0,
      },
      host: heartbeat.host(),
    }),
    settings: () => ({ config, identities: {} }),
    configure(next) {
      config = next;
      audit.append({
        at: clock.now(),
        type: 'configure',
        deviceId: null,
        requestId: null,
        bindingHash: null,
        detail: 'monitor',
      });
    },
  };
}

export function createInMemoryProposals(): ProposalService {
  const proposals = new Map<string, Proposal>();
  return {
    add: (proposal) => void proposals.set(proposal.id, proposal),
    list: () => [...proposals.values()],
    settle(id, state) {
      const proposal = proposals.get(id);
      if (!proposal) return err({ type: 'not_found' });
      if (proposal.state !== 'open') {
        return proposal.state === state ? ok(proposal) : err({ type: 'not_settleable' });
      }
      const next = { ...proposal, state };
      proposals.set(id, next);
      return ok(next);
    },
  };
}

export function createInMemoryDrafts(): DraftService {
  return { dispose: () => {} };
}
