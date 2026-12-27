/** Test support: what the factory host reports, healthy unless a test says otherwise. */
import type {
  BoundPayload,
  DigestItem,
  Escalation,
  MonitorStatus,
} from '@emdash/core/runtimes/factory/api';
import type { HostState } from '../api/contract';

export const HOST_NOW = 1_000_000_000;

const source: MonitorStatus['github'] = {
  enabled: true,
  paused: false,
  lastPollAt: HOST_NOW,
  lastOkAt: HOST_NOW,
  effectiveIntervalMs: 60_000,
  error: null,
  capped: false,
};

export function hostStatus(over: Partial<MonitorStatus> = {}): MonitorStatus {
  return {
    github: source,
    linear: source,
    slack: { ...source, enabled: false, lastPollAt: null, lastOkAt: null },
    triage: {
      runsThisHour: 0,
      usdToday: 0,
      lastOkAt: HOST_NOW,
      consecutiveFailures: 0,
      capped: false,
      error: null,
    },
    push: {
      activeSubscriptions: 1,
      lastPushOkAt: HOST_NOW,
      consecutiveFailures: 0,
      pushesToday: 0,
      pushesThisWeek: 0,
    },
    host: {
      version: '0.4.0',
      apiVersion: '1.0',
      schemaVersion: 1,
      paused: false,
      rebootRequiredSince: null,
      diskFreeBytes: 1e11,
      versionsLockAgeDays: 1,
      tailnet: 'ok',
      devServerActive: true,
    },
    ...over,
  };
}

export const hostState = (over: Partial<HostState> = {}): HostState => ({
  connection: 'connected',
  escalations: [],
  digest: [],
  status: hostStatus(),
  ...over,
});

const choice = (id: string, label: string, destructive = false) => ({
  id,
  label,
  destructive,
  roles: ['phone' as const, 'desktop' as const],
});

const BOUND: Record<Escalation['kind'], BoundPayload> = {
  permission: {
    type: 'tool',
    provider: 'claude',
    toolName: 'Bash',
    toolCallId: 'c',
    inputJson: '{}',
    sessionEpoch: 'x',
  },
  question: { type: 'subject', key: 'question:c1' },
  draft: {
    type: 'draft',
    eventId: 'e1',
    target: { source: 'github', container: 'o/r', thread: '1' },
    text: 'Thanks, merged.',
  },
  host: { type: 'subject', key: 'host:disk_low' },
};
const CHOICES: Record<Escalation['kind'], Escalation['choices']> = {
  permission: [choice('allow-once', 'Allow once', true), choice('deny', 'Deny')],
  question: [],
  draft: [choice('send', 'Send', true), choice('discard', 'Discard')],
  host: [choice('ack', 'Acknowledge')],
};

export function escalation(kind: Escalation['kind'], over: Partial<Escalation> = {}): Escalation {
  return {
    id: `${kind}-1`,
    kind,
    title: `A ${kind}`,
    body: '',
    untrustedText: null,
    subject: { projectId: null, taskId: null, jobId: null, conversationId: null, url: null },
    bound: BOUND[kind],
    recommended: null,
    dedupeKey: `${kind}:s1`,
    producer: kind === 'draft' ? 'monitor' : kind === 'host' ? 'host' : 'desktop',
    producerDeviceId: null,
    urgency: kind === 'draft' ? 'digest' : 'normal',
    choices: [...CHOICES[kind], choice('later', 'Later')],
    bindingHash: 'a'.repeat(64),
    revision: 0,
    createdAt: HOST_NOW,
    expiresAt: HOST_NOW + 1_000_000,
    state: 'open',
    answer: null,
    settledAt: null,
    retractReason: null,
    ...over,
  };
}

export const digestItem = (over: Partial<DigestItem> = {}): DigestItem => ({
  id: 'd1',
  at: HOST_NOW,
  source: 'github',
  kind: 'event',
  subjectKey: 'github:o/r#1',
  count: 1,
  title: 'Mentioned in o/r#1',
  summary: '',
  quote: null,
  url: 'https://github.com/o/r/issues/1',
  escalationId: null,
  eventId: 'e1',
  ...over,
});
