/**
 * The domain services the composition root wires together, one per owner folder under `../node`.
 * `./fakes` implements each in memory; an owner replaces its `node/<folder>/index.ts` export.
 */
import type { Result, Unsubscribe } from '@emdash/shared';
import type { Clock } from '@emdash/shared/scheduling';
import type { FactoryError, FleetCounts, FleetPublish } from './contract';
import type { Device, PendingRegistration, PhoneRegistration, PushSubscription } from './devices';
import type {
  ClientRole,
  Escalation,
  ProducerRole,
  RetractReason,
  VerdictBinding,
  VerdictProof,
} from './escalations';
import type { DigestItem, FactoryEvent, Proposal } from './events';
import type { FleetRow } from './fleet';
import type { Heartbeat, HostCaps, MonitorConfig, MonitorSettings, MonitorStatus } from './monitor';
import type { AuditLog, SecretName, Verdict } from './ports';

export type FactoryResult<T> = Result<T, { type: FactoryError }>;

export interface Producer {
  role: ProducerRole;
  deviceId: string | null;
}
export interface Answerer {
  role: ClientRole;
  deviceId: string;
}
/** Verifies a phone assertion over `challenge` against the device's pinned key. */
export type AssertionCheck = (proof: VerdictProof, challenge: Uint8Array) => Promise<boolean>;

/** An owner that holds a timer, socket or file releases it here; `runtime.dispose` calls it. */
interface Disposable {
  dispose?(): void | Promise<void>;
}

interface Observable extends Disposable {
  onChange(listener: () => void): Unsubscribe;
}

export interface EscalationService extends Observable {
  publish(
    producer: Producer,
    input: unknown
  ): Promise<FactoryResult<{ id: string; deduped: boolean; revision: number }>>;
  open(
    deviceId: string,
    id: string
  ): FactoryResult<{ escalation: Escalation; nonce: { nonce: string; expiresAt: number } }>;
  answer(
    by: Answerer,
    answer: { binding: VerdictBinding; proof: VerdictProof | null },
    check: AssertionCheck
  ): Promise<FactoryResult<Escalation>>;
  list(): Escalation[];
  /** Null for the host's own producers: P-05's drafts, and `host` alarms. */
  verdicts(producerDeviceId: string | null): Verdict[];
  settle(
    producerDeviceId: string | null,
    id: string,
    outcome: 'applied' | 'stale' | 'expired'
  ): FactoryResult<void>;
  retract(producerDeviceId: string | null, id: string, reason: RetractReason): FactoryResult<void>;
  /** A desktop's `auth.hello`. A new epoch must republish within 2 minutes. */
  noteEpoch(deviceId: string, epoch: string): void;
  /** Expiry, `producer_gone`. Runs before every read and write, and on the runtime's tick. */
  sweep(): void;
  /** After a rollback (O-06): nothing open or answered survives. */
  expireAllOpen(): void;
}

export interface DeviceService extends Observable {
  createPairing(codeHash: string): { expiresAt: number };
  register(input: PhoneRegistration): Promise<FactoryResult<{ deviceId: string; token: string }>>;
  pending(): PendingRegistration[];
  activate(id: string): FactoryResult<void>;
  list(): Device[];
  get(id: string): Device | null;
  revoke(id: string): FactoryResult<void>;
  setPushSubscription(id: string, sub: PushSubscription): FactoryResult<void>;
  authenticatePhone(token: string): Promise<Device | null>;
  /** N-05 records the `ref` of the test push it just sent; only the latest one can be acked. */
  noteTestPush?(id: string, ref: string): void;
  /** `POST /push-ack` (§3.4): sets `lastTestPushAckAt` if `ref` is the latest, else nothing. */
  ackTestPush?(id: string, ref: string): boolean;
  /** The push service no longer knows `endpoint`. A subscription renewed since is kept. */
  dropPushSubscription?(id: string, endpoint: string): void;
  /** Counter rule (§3.4), after a valid assertion: false when the count did not go up. */
  noteSignCount?(id: string, signCount: number): boolean;
  /** Stamps `lastSeenAt` when the device connects. */
  noteSeen?(id: string): void;
  /** `authorize-desktop` only; never over Wire (§3.4). */
  authorizeDesktop(publicKey: string, label: string): Device;
}

/** N-04's verifiers. */
export interface Verifier {
  registration(input: PhoneRegistration): Promise<Device['credential'] | null>;
  assertion(device: Device, proof: VerdictProof, challenge: Uint8Array): Promise<boolean>;
  /** The authenticator's signature counter in a proof that `assertion` accepted. */
  signCount?(proof: VerdictProof): number;
}

export interface FleetService extends Observable {
  publish(deviceId: string, input: FleetPublish): void;
  rows(): FleetRow[];
  counts(): FleetCounts;
  addDigest(item: Omit<DigestItem, 'id' | 'at'>): void;
  digest(since: number): DigestItem[];
  /** Host time the desktop was last in use (`receivedAt - idleMs`), for E-02's presence rule. */
  desktopActiveAt(): number | null;
  /** Host time of the last `fleet.publish`, for the "desktop is publishing" half of that rule. */
  desktopPublishedAt(): number | null;
  /** The runtime's tick, for what has no change event: E-07 checks the monitor's caps here. */
  tick?(): void;
}

export interface HeartbeatService extends Observable {
  current(): Heartbeat;
  pause(deviceId: string, reason: string): void;
  resume(deviceId: string): void;
  /** `monitor.status.host`. */
  host(): MonitorStatus['host'];
  /** The minter or the push sender saw this credential refused, or accepted again. */
  noteCredential(secret: SecretName, rejected: boolean): void;
  /** The push service accepted a weekly test push, sent at `sentAt`, for this subscription. */
  noteTestPush(sub: PushSubscription, sentAt: number): void;
}

export interface DeliveryService {
  hostCaps(): HostCaps;
  setHostCaps(caps: HostCaps): void;
  /** Push health, reported as `monitor.status.push`. */
  stats(): MonitorStatus['push'];
  dispose(): void;
}

export interface MonitorService extends Disposable {
  status(): MonitorStatus;
  configure(config: MonitorConfig): void;
  /** The config with every send that failed the identity check turned off (P-05 reads it). */
  config?(): MonitorConfig;
  /** Settles once the send identities of the current config have been checked. */
  ready?(): Promise<void>;
  /** The config as it was set, with the result of each identity check (the desktop's settings). */
  settings?(): MonitorSettings;
  /**
   * New events, each at least once, in the order the source gave them (P-04 reads it). A listener
   * stores what it needs before it returns: the cursor moves on right after, unless it throws.
   */
  onEvent?(listener: (event: FactoryEvent) => void): Unsubscribe;
  /**
   * P-05 takes a suggested reply here. It resolves true once the reply is stored, or false to leave
   * it as a digest line. The target comes from `event`; the model never names one. A crash can hand
   * over the same event again.
   */
  onDraft?(
    handler: (draft: { event: FactoryEvent; text: string }) => Promise<boolean>
  ): Unsubscribe;
}

export interface ProposalService extends Disposable {
  add(proposal: Proposal): void;
  list(): Proposal[];
  settle(id: string, state: 'consumed' | 'dismissed'): FactoryResult<Proposal>;
}

export interface DraftService {
  /** Waits for a send that is under way. */
  dispose(): void | Promise<void>;
}

/** The process's state dir and its config keys (`WS/src/config.ts`), for owners to read. */
export interface HostConfig {
  stateDir: string;
  triageSocketPath?: string;
  auditLogPath?: string;
  gatewayListen?: string;
  gatewayHost?: string;
  rpId?: string;
  mobileDistDir?: string;
  backupTarget?: string;
  pinnedServerVersion?: string;
  pinnedServerSha256?: string;
  vapidSubject?: string;
  deadManUrl?: string;
  /** Reported by `monitor.status.host`. */
  appVersion?: string;
  schemaVersion?: number;
  /** The Sentinel GitHub App's id. */
  sentinelAppId?: string;
}

export interface HostDeps {
  clock: Clock;
  config: HostConfig;
}

export interface ServiceDeps extends HostDeps {
  audit: AuditLog;
}
