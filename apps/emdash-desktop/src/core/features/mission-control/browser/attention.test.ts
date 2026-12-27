import { expect, it } from 'vitest';
import { digestItem, escalation, hostState, hostStatus, HOST_NOW } from '../testing/host-fixture';
import { attentionItems, leaseItems } from './attention';

const ids = (...args: Parameters<typeof attentionItems>) =>
  attentionItems(...args).map((item) => item.id);

it('says nothing about a healthy host, no host, or one that is still connecting', () => {
  expect(ids(hostState(), false, HOST_NOW)).toEqual([]);
  expect(ids(null, false, HOST_NOW)).toEqual([]);
  expect(ids(hostState({ connection: 'connecting', status: null }), false, HOST_NOW)).toEqual([]);
});

it('says only that the host is unreachable: the rest is old news', () => {
  const state = hostState({
    connection: 'unreachable',
    escalations: [escalation('host')],
    digest: [digestItem()],
  });
  expect(ids(state, false, HOST_NOW)).toEqual(['unreachable']);
  expect(ids({ ...state, connection: 'version_mismatch' }, false, HOST_NOW)).toEqual([
    'version_mismatch',
  ]);
});

it('lists push problems, degraded checks and open host escalations', () => {
  const healthy = hostStatus();
  const status = hostStatus({
    github: { ...healthy.github, error: 'network' },
    linear: { ...healthy.linear, lastPollAt: HOST_NOW - 200_000 },
    triage: { ...healthy.triage, error: 'rate_limited' },
    push: { ...healthy.push, activeSubscriptions: 0, consecutiveFailures: 2 },
    host: {
      ...healthy.host,
      rebootRequiredSince: 1,
      versionsLockAgeDays: 61,
      devServerActive: false,
    },
  });
  const disk = escalation('host', { dedupeKey: 'host:disk_low' });
  expect(ids(hostState({ status, escalations: [disk] }), false, HOST_NOW)).toEqual([
    'host-1',
    'no_phone',
    'push_failing',
    'source_error:github',
    'source_behind:linear',
    'triage_failing',
    'reboot_required',
    'versions_lock_old',
    'dev_server_inactive',
  ]);
});

it('does not repeat what a host escalation says, also after it was acknowledged', () => {
  const healthy = hostStatus();
  const status = hostStatus({
    github: { ...healthy.github, error: 'auth_expired' },
    linear: { ...healthy.linear, error: 'config' },
    push: { ...healthy.push, activeSubscriptions: 0 },
  });
  const alarm = (id: string, key: string) =>
    escalation('host', { id, dedupeKey: `host:${key}`, state: 'answered' });
  const escalations = [
    alarm('a', 'push_broken'),
    alarm('b', 'credential_rejected:github-app-key'),
    alarm('c', 'send-identity:linear'),
  ];
  expect(ids(hostState({ status, escalations }), false, HOST_NOW)).toEqual([]);
});

it('lists every gate slot held too long, with who holds it', () => {
  expect(leaseItems([])).toEqual([]);
  const [first, second, own, ownElsewhere] = leaseItems([
    { id: '0:1', pid: 7, folder: 'fix-login' },
    { id: '1:2', pid: 8, folder: null },
    { id: '2:3', pid: null, folder: 'fix-login' },
    { id: '3:4', pid: null, folder: null },
  ]);
  expect(first).toMatchObject({
    id: 'gate_lease:0:1',
    title: 'A heavy command has held a gate slot for over 30 minutes',
  });
  expect(first!.detail).toContain('Process 7 in fix-login.');
  expect(second!.detail).toContain('Process 8.');
  expect(own!.detail).toMatch(/^Run by Ninebrains in fix-login\. Other checks/);
  expect(ownElsewhere!.detail).toMatch(/^Run by Ninebrains\. Other checks/);
});

it('names a paused host only while this Mac is not paused itself', () => {
  const status = hostStatus({ host: { ...hostStatus().host, paused: true } });
  const state = hostState({ status });
  expect(attentionItems(state, false, HOST_NOW)).toMatchObject([
    { id: 'host_paused', resume: true },
  ]);
  expect(ids(state, true, HOST_NOW)).toEqual([]);
});
