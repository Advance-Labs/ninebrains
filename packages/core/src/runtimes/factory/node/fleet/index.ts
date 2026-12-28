/**
 * Owner: E-07 (fleet and digest). The re-derivation is the shared projection (`api/fakes`); this adds
 * what a host needs: the last publication and the digest lines in `factory.db`, the 60 s `no_signal`
 * timer, and the lines that are not escalations (R4-10): blocked, stall, paused, budget, cap and
 * desktop_offline. Ready PRs get no line (R5-16).
 */
import { createEmitter } from '@emdash/shared';
import type { TimerHandle } from '@emdash/shared/scheduling';
import { randomToken } from '../../api/canonical';
import type { FleetPublish } from '../../api/contract';
import type { DigestItem } from '../../api/events';
import { createInMemoryFleet } from '../../api/fakes/services';
import { FLEET_STALE_AFTER_MS, type FleetRow } from '../../api/fleet';
import { CLOSED_RETENTION_MS } from '../../api/lifecycle';
import type { MonitorStatus } from '../../api/monitor';
import type { EscalationService, FleetService, ServiceDeps } from '../../api/services';
import { openFactoryDb } from '../db';

type Line = Pick<DigestItem, 'kind' | 'subjectKey' | 'title' | 'summary'> &
  Partial<Pick<DigestItem, 'source' | 'quote' | 'url'>>;

interface State {
  publication: { deviceId: string; receivedAt: number; input: FleetPublish } | null;
  /** `kind subjectKey` of every condition that already has its line and still holds. */
  written: string[];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS digest (at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS fleet_state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;
const CAP_SOURCES = ['github', 'linear', 'slack', 'triage'] as const;
const IN_FLIGHT = new Set(['claimed', 'running', 'verifying']);
const OFFLINE = 'desktop_offline desktop';

function rowLines(row: FleetRow): Line[] {
  const { job, landing, stall } = row.signals;
  const subjectKey = row.id.startsWith('job:') ? row.id : `task:${row.id}`;
  const about = { subjectKey, quote: row.name.slice(0, 600), url: row.pr?.url ?? null };
  const lines: Line[] = [];
  const failed = job?.state === 'blocked' || job?.state === 'failed';
  if (failed || landing?.state === 'needs_human') {
    const title = failed ? `Job ${job.state}` : 'Pull request needs you';
    lines.push({ ...about, kind: 'blocked', title, summary: 'Open it in Mission Control.' });
  }
  if (stall) {
    const summary = 'The session is working with no output or status change.';
    lines.push({ ...about, kind: 'stall', title: 'Session stalled', summary });
  }
  return lines;
}

function pauseLines(pause: FleetPublish['pause']): Line[] {
  if (!pause.paused) return [];
  const line = { subjectKey: 'pause', quote: pause.reason?.slice(0, 600) ?? null };
  const summary = 'No new jobs are dispatched until you press Resume on the desktop.';
  const paused: Line = { ...line, kind: 'paused', title: 'Factory paused', summary };
  if (pause.source !== 'budget') return [paused];
  return [paused, { ...line, kind: 'budget', title: 'Dispatch budget reached', summary }];
}

function capLines(status: MonitorStatus | undefined): Line[] {
  return CAP_SOURCES.filter((source) => status?.[source].capped).map((source) => ({
    kind: 'cap',
    source: source === 'triage' ? 'factory' : source,
    subjectKey: `cap:${source}`,
    title: `${source} is capped`,
    summary: 'The hourly or daily cap is reached. New events go to the digest without triage.',
  }));
}

export function createFleet(
  deps: ServiceDeps & { escalations: EscalationService; monitorStatus?: () => MonitorStatus }
): FleetService {
  const { clock } = deps;
  const db = openFactoryDb(deps.config.stateDir, SCHEMA);
  const insert = db.prepare('INSERT INTO digest (at, data) VALUES (?, ?)');
  const prune = db.prepare('DELETE FROM digest WHERE at < ?');
  const since = db.prepare('SELECT data FROM digest WHERE at >= ? ORDER BY rowid');
  const load = db.prepare('SELECT data FROM fleet_state WHERE id = 1');
  const save = db.prepare(
    'INSERT INTO fleet_state (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data'
  );

  const projection = createInMemoryFleet(deps);
  const stored = load.get();
  const state: State = stored
    ? (JSON.parse(String(stored['data'])) as State)
    : { publication: null, written: [] };
  const written = new Set(state.written);
  const persist = () => {
    state.written = [...written];
    save.run(JSON.stringify(state));
  };

  const addDigest = (item: Omit<DigestItem, 'id' | 'at'>) => {
    const at = clock.now();
    prune.run(at - CLOSED_RETENTION_MS);
    insert.run(at, JSON.stringify({ ...item, id: randomToken(16), at }));
  };
  const write = (line: Line) =>
    addDigest({
      source: 'factory',
      quote: null,
      url: null,
      count: 1,
      escalationId: null,
      eventId: null,
      ...line,
    });

  /** One line when a condition starts; it may be written again only after it has cleared. */
  const reconcile = (kinds: ReadonlySet<DigestItem['kind']>, lines: Line[]) => {
    const now = new Map(lines.map((line) => [`${line.kind} ${line.subjectKey}`, line]));
    let changed = false;
    for (const key of written) {
      if (kinds.has(key.split(' ')[0] as DigestItem['kind']) && !now.has(key)) {
        changed = written.delete(key);
      }
    }
    for (const [key, line] of now) {
      if (written.has(key)) continue;
      write(line);
      written.add(key);
      changed = true;
    }
    if (changed) persist();
  };

  const checkCaps = () => {
    let status: MonitorStatus | undefined;
    try {
      status = deps.monitorStatus?.();
    } catch {
      return; // a host probe failed, which says nothing about a cap, and must not end the host's tick
    }
    reconcile(new Set(['cap']), capLines(status));
  };

  let timer: TimerHandle | undefined;
  /** Rows turn `no_signal` with time alone, so the live models need their own event for it. */
  const staled = createEmitter<void>();
  const onStale = () => {
    staled.emit();
    if (written.has(OFFLINE)) return;
    const inFlight = projection.rows().filter((r) => IN_FLIGHT.has(r.signals.job?.state ?? ''));
    write({
      kind: 'desktop_offline',
      subjectKey: 'desktop',
      title: `Desktop offline with ${inFlight.length} factory jobs in flight`,
      summary: 'The desktop stopped publishing. Its rows show no signal until it returns.',
      quote:
        inFlight
          .map((r) => r.name)
          .join('\n')
          .slice(0, 600) || null,
    });
    written.add(OFFLINE);
    persist();
  };
  const watch = (receivedAt: number) => {
    timer?.dispose();
    // Stale means strictly older than the limit, as in `deriveFleetGroup`.
    const due = receivedAt + FLEET_STALE_AFTER_MS + 1 - clock.now();
    timer = clock.schedule(Math.max(0, due), onStale, { unref: true });
  };

  if (state.publication) {
    const { deviceId, input, receivedAt } = state.publication;
    projection.publish(deviceId, input, receivedAt);
    watch(receivedAt);
  }

  return {
    ...projection,
    publish(deviceId, input) {
      const receivedAt = clock.now();
      projection.publish(deviceId, input, receivedAt);
      state.publication = { deviceId, receivedAt, input };
      written.delete(OFFLINE);
      persist();
      watch(receivedAt);
      // `rows()` has already left out proposed and archived jobs.
      reconcile(new Set(['blocked', 'stall', 'paused', 'budget']), [
        ...projection.rows().flatMap(rowLines),
        ...pauseLines(input.pause),
      ]);
      checkCaps();
    },
    tick: checkCaps,
    onChange(listener) {
      const unsubscribe = [projection.onChange(listener), staled.subscribe(listener)];
      return () => unsubscribe.forEach((stop) => stop());
    },
    addDigest,
    digest(from) {
      const oldest = Math.max(from, clock.now() - CLOSED_RETENTION_MS);
      return since.all(oldest).map((row) => JSON.parse(String(row['data'])) as DigestItem);
    },
    dispose() {
      timer?.dispose();
      db.close();
    },
  };
}
