/** What the status screen says about each part of the host. */
import type { MonitorStatus } from '@emdash/core/runtimes/factory/api';

const MINUTE = 60_000;

/** "3m", "2h", "5d". Both ends of `ms` are the host's clock, never this phone's. */
export function duration(ms: number): string {
  if (ms < MINUTE) return 'now';
  if (ms < 60 * MINUTE) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < 24 * 60 * MINUTE) return `${Math.floor(ms / (60 * MINUTE))}h`;
  return `${Math.floor(ms / (24 * 60 * MINUTE))}d`;
}

const ago = (at: number | null, hostNow: number) => {
  if (at === null) return 'never';
  const text = duration(hostNow - at);
  return text === 'now' ? 'just now' : `${text} ago`;
};

export interface StatusLine {
  text: string;
  tone: 'success' | 'warning' | 'error' | 'neutral';
}

const ERRORS = {
  auth_expired: 'Sign-in expired',
  rate_limited: 'Rate limited',
  network: 'Network error',
  config: 'Not set up correctly',
  unavailable: 'Unavailable',
  invalid_output: 'Unusable answers',
} as const;

export function sourceLine(source: MonitorStatus['github'], hostNow: number): StatusLine {
  if (!source.enabled) return { text: 'Off', tone: 'neutral' };
  if (source.error) {
    const text = `${ERRORS[source.error]}, last worked ${ago(source.lastOkAt, hostNow)}`;
    return { text, tone: 'error' };
  }
  if (source.paused) return { text: 'Paused', tone: 'warning' };
  if (source.lastOkAt === null) return { text: 'Not checked yet', tone: 'neutral' };
  if (source.capped) return { text: 'Hit its limit, digest only', tone: 'warning' };
  return { text: `OK, checked ${ago(source.lastOkAt, hostNow)}`, tone: 'success' };
}

export function triageLine(triage: MonitorStatus['triage'], hostNow: number): StatusLine {
  if (triage.error) {
    const text = `${ERRORS[triage.error]}, last worked ${ago(triage.lastOkAt, hostNow)}`;
    return { text, tone: 'error' };
  }
  if (triage.capped) return { text: 'Hit its limit, digest only', tone: 'warning' };
  if (triage.lastOkAt === null) return { text: 'Not run yet', tone: 'neutral' };
  return { text: `OK, ran ${ago(triage.lastOkAt, hostNow)}`, tone: 'success' };
}

export function pushLine(push: MonitorStatus['push']): StatusLine {
  if (push.activeSubscriptions === 0) return { text: 'No phone can receive them', tone: 'error' };
  if (push.consecutiveFailures > 0) {
    return { text: `The last ${push.consecutiveFailures} failed to send`, tone: 'warning' };
  }
  return {
    text: `OK, ${push.pushesToday} today, ${push.pushesThisWeek} this week`,
    tone: 'success',
  };
}

export function hostLine(host: MonitorStatus['host'], hostNow: number): StatusLine {
  if (host.rebootRequiredSince !== null) {
    const since = duration(hostNow - host.rebootRequiredSince);
    return {
      text: since === 'now' ? 'Reboot required' : `Reboot required for ${since}`,
      tone: 'warning',
    };
  }
  return { text: `Version ${host.version}`, tone: 'neutral' };
}
