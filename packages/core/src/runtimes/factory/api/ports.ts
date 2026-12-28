/** Ports between the factory lanes (contracts §3.7). Fakes live in `./fakes`. */
import type { Result, Unsubscribe } from '@emdash/shared';
import type { PushPayload, PushSubscription } from './devices';
import type { EscalationInput, VerdictBinding, VerdictProof } from './escalations';
import type { TriageVerdict } from './events';
import type { MonitorStatus } from './monitor';

export type PublishError = 'forbidden_kind' | 'invalid_input' | 'unavailable';

export interface Verdict {
  id: string;
  choiceId: string | null;
  expired: boolean;
  proof: VerdictProof | null;
  binding: VerdictBinding | null;
}

/** E-03's desktop bridge is the only caller. */
export interface EscalationPublisher {
  publish(
    input: EscalationInput
  ): Promise<Result<{ id: string; deduped: boolean; revision: number }, PublishError>>;
  onVerdict(handler: (verdict: Verdict) => void): Unsubscribe;
  settle(id: string, outcome: 'applied' | 'stale' | 'expired'): Promise<void>;
  retract(id: string, reason: 'resolved' | 'superseded'): Promise<void>;
}

/** P implements (client of the triage unit). */
export interface TriageModel {
  run(input: {
    rule: string;
    container: string;
    fencedText: string;
  }): Promise<
    Result<TriageVerdict, 'invalid_output' | 'capped' | 'auth_expired' | 'rate_limited' | 'failed'>
  >;
  /** The `triage` line of `monitor.status`. The caps count every caller's runs. */
  status?(): MonitorStatus['triage'];
  dispose?(): void;
}

/** N implements on `web-push`. */
export interface PushSender {
  /**
   * The VAPID public key as base64url of the uncompressed P-256 point (65 bytes); `null` until one
   * exists. The phone resubscribes when it changes.
   */
  applicationServerKey(): Promise<string | null>;
  send(
    sub: PushSubscription,
    payload: PushPayload,
    opts: { urgency: 'normal' | 'high'; ttlSec: number }
  ): Promise<Result<void, 'gone' | 'rejected' | 'network'>>;
}

/** `slack-app-token` only if S0-a picks Socket Mode. No notifications PAT, no backup key. */
export const secretNames = [
  'github-sentinel-app.pem',
  'slack-bot-token',
  'slack-app-token',
  'linear-api-key', // the Linear OAuth app actor token
  'vapid-private.jwk',
  'dead-man-url',
] as const;
export const triageSecretNames = ['claude-triage-token'] as const; // nbtriage's own store
export type SecretName = (typeof secretNames)[number] | (typeof triageSecretNames)[number];

/** P implements, host only. */
export interface SecretStore {
  get(name: SecretName): Promise<Result<string, 'missing' | 'unsafe_permissions'>>;
  set(name: SecretName, value: string): Promise<Result<void, 'unsafe_permissions'>>;
}

/** P implements (node:crypto JWT), host only, Sentinel only. */
export interface GitHubAppTokenMinter {
  /**
   * `repo` is `owner/repo`, or `org/*` for every repo Lucas selected in that org. The second form
   * takes read permissions only.
   */
  mint(
    repo: string,
    permissions: Partial<
      Record<'pull_requests' | 'issues' | 'checks' | 'metadata', 'read' | 'write'>
    >
  ): Promise<Result<{ token: string; expiresAt: number }, 'auth' | 'network'>>;
}

export interface AuditEntry {
  at: number;
  type:
    | 'verdict'
    | 'settle'
    | 'send'
    | 'pair'
    | 'revoke'
    | 'pause'
    | 'resume'
    | 'configure'
    | 'upgrade'
    | 'rollback';
  deviceId: string | null;
  requestId: string | null;
  bindingHash: string | null;
  detail: string; // `send`: canonical JSON of {endpoint, eventId, target}
}

/** E-01 implements; the file is chattr +a (O-01). */
export interface AuditLog {
  append(entry: AuditEntry): void;
  /**
   * Whether a `send` entry names this event, in the log or a rotated part of it. P-05 refuses to send
   * without it.
   */
  wasSent?(eventId: string): boolean;
}
