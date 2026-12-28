/** What the factory host and this Mac's gate need from Lucas, for the one banner (V-05). Pure. */
import type { Escalation } from '@emdash/core/runtimes/factory/api';
import type { GateLease, HostState } from '../api/contract';

export type AttentionItem = {
  id: string;
  title: string;
  detail: string | null;
  /** An open alarm, which can be acknowledged. */
  escalation?: Escalation;
  /** Resume is what clears it. */
  resume?: true;
};

const SOURCES = { github: 'GitHub', linear: 'Linear', slack: 'Slack' } as const;
const SOURCE_ERROR = {
  auth_expired: 'Its token was rejected.',
  rate_limited: 'It is rate limited.',
  network: 'It could not be reached.',
  config: 'Its settings do not match its token.',
} as const;
const VERSIONS_LOCK_OLD_DAYS = 60;
const RUN_DOCTOR = 'Run doctor on the host for details.';

/** One line per gate slot held for more than 30 minutes (R5-26): it keeps other checks waiting. */
export const leaseItems = (leases: readonly GateLease[]): AttentionItem[] =>
  leases.map(({ id, pid, folder }) => ({
    id: `gate_lease:${id}`,
    title: 'A heavy command has held a gate slot for over 30 minutes',
    detail: `${pid === null ? 'Run by Ninebrains' : `Process ${pid}`}${folder ? ` in ${folder}` : ''}. Other checks may be waiting for it. It is stopped after 90 minutes.`,
  }));

export function attentionItems(
  host: HostState | null | undefined,
  /** This Mac's own Pause already has its line and its Resume. */
  pausedHere: boolean,
  now: number
): AttentionItem[] {
  if (!host || host.connection === 'connecting') return [];
  if (host.connection === 'version_mismatch') {
    const detail = 'This app and the host need the same major version. Update the older one.';
    return [{ id: 'version_mismatch', title: 'The factory host speaks another version', detail }];
  }
  if (host.connection === 'unreachable') {
    const detail = 'Drafts, phone requests and the digest are as of the last contact.';
    return [{ id: 'unreachable', title: 'The factory host is unreachable', detail }];
  }

  const alarms = host.escalations.filter((e) => e.kind === 'host');
  const raised = (check: string) => alarms.some((e) => e.dedupeKey.startsWith(`host:${check}`));
  const items: AttentionItem[] = alarms
    .filter((e) => e.state === 'open')
    .map((e) => ({ id: e.id, title: e.title, detail: e.body, escalation: e }));
  const add = (id: string, title: string, detail: string | null = null) =>
    items.push({ id, title, detail });

  const { status } = host;
  if (!status) return items;
  if (status.host.paused && !pausedHere) {
    items.push({
      id: 'host_paused',
      title: 'The factory host is paused',
      detail: 'It watches and triages nothing until you resume.',
      resume: true,
    });
  }
  if (status.push.activeSubscriptions === 0 && !raised('push_broken')) {
    add('no_phone', 'No phone can receive pushes', 'Pair a phone in Machines, under Devices.');
  }
  if (status.push.consecutiveFailures > 0) {
    add(
      'push_failing',
      'Push notifications are failing',
      `${status.push.consecutiveFailures} in a row.`
    );
  }
  for (const name of ['github', 'linear', 'slack'] as const) {
    const source = status[name];
    if (!source.enabled || source.paused || status.host.paused) continue;
    const known =
      (source.error === 'auth_expired' && raised('credential_rejected')) ||
      (source.error === 'config' && raised(`send-identity:${name}`)) ||
      raised('source_silent');
    if (source.error && !known) {
      add(`source_error:${name}`, `${SOURCES[name]} has an error`, SOURCE_ERROR[source.error]);
    }
    const behind =
      source.lastPollAt !== null && now - source.lastPollAt > 3 * source.effectiveIntervalMs;
    if (behind && !source.error && !known) {
      add(`source_behind:${name}`, `${SOURCES[name]} is behind`, 'It has missed several checks.');
    }
  }
  const { error } = status.triage;
  if (error && !(error === 'auth_expired' && raised('credential_rejected'))) {
    add('triage_failing', 'Triage is failing', 'New events go to the digest without triage.');
  }
  if (status.host.rebootRequiredSince !== null) {
    add('reboot_required', 'The factory host needs a reboot');
  }
  if (status.host.versionsLockAgeDays > VERSIONS_LOCK_OLD_DAYS) {
    const detail = `Its pinned versions are ${status.host.versionsLockAgeDays} days old.`;
    add('versions_lock_old', 'The factory host needs updates', detail);
  }
  if (!status.host.devServerActive) {
    add('dev_server_inactive', 'The host dev server is not running', RUN_DOCTOR);
  }
  return items;
}
