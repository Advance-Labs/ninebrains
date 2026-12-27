/**
 * Owner: P-04. The factory's client of the triage unit. It holds the caps, the back-off and the
 * health in `factory.db`: the unit is the less trusted side and keeps no state.
 */
import { createConnection, type Socket } from 'node:net';
import { err, ok } from '@emdash/shared';
import type { TimerHandle } from '@emdash/shared/scheduling';
import { client, connect, streamTransport } from '@emdash/wire/rpc';
import {
  HOST_TZ,
  MAX_TRIAGE_RUNS_PER_HOUR,
  MAX_TRIAGE_USD_PER_DAY,
  MAX_TRIAGE_USD_PER_RUN,
  type MonitorStatus,
} from '../../api/monitor';
import type { TriageModel } from '../../api/ports';
import type { HostDeps } from '../../api/services';
import { openFactoryDb } from '../db';
import {
  DEFAULT_TRIAGE_SOCKET_PATH,
  triageReplySchema,
  triageUnitContract,
  type TriageReply,
  type TriageRequest,
} from './contract';

export { createTriageUnit } from './unit';
export { DEFAULT_TRIAGE_SOCKET_PATH } from './contract';

const HOUR = 3_600_000;
/** When the CLI did not say when the limit resets. */
const BACK_OFF_MS = HOUR / 2;
/** Past a weekly limit: a wrong clock in the unit must not turn triage off for good. */
const MAX_BACK_OFF_MS = 8 * 24 * HOUR;
/** Longer than the unit gives the CLI. */
const REPLY_TIMEOUT_MS = 150_000;
/** How soon a failure is checked again when no event comes. */
export const RECHECK_MS = 15 * 60_000;
/** Written here, so no outside text can make a check fail. Its verdict is dropped. */
const RECHECK: TriageRequest = {
  rule: 'health check',
  container: 'none',
  fencedText: 'This is an automatic check, not a message. There is nothing to know or do.',
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS triage_runs (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, usd REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS triage_health (id INTEGER PRIMARY KEY CHECK (id = 0), data TEXT NOT NULL);
`;

type Health = Pick<MonitorStatus['triage'], 'lastOkAt' | 'consecutiveFailures' | 'error'> & {
  retryAt: number;
};
const HEALTHY: Health = { lastOkAt: null, consecutiveFailures: 0, error: null, retryAt: 0 };

const day = new Intl.DateTimeFormat('en-CA', { timeZone: HOST_TZ, dateStyle: 'short' });
/** The calendar day in the host's time zone, on which the daily cap resets. */
export const dayOf = (at: number): string => day.format(at);

/** Nothing was sent, so nothing was spent. */
class Unreachable extends Error {}

export function createTriage({ clock, config }: HostDeps): Required<TriageModel> {
  const db = openFactoryDb(config.stateDir, SCHEMA);
  const begin = db.prepare('INSERT INTO triage_runs (at, usd) VALUES (?, ?)');
  const charge = db.prepare('UPDATE triage_runs SET usd = ? WHERE id = ?');
  const cancel = db.prepare('DELETE FROM triage_runs WHERE id = ?');
  const prune = db.prepare('DELETE FROM triage_runs WHERE at < ?');
  const runs = db.prepare('SELECT at, usd FROM triage_runs WHERE at > ?');
  const readHealth = db.prepare('SELECT data FROM triage_health WHERE id = 0');
  const writeHealth = db.prepare('INSERT OR REPLACE INTO triage_health (id, data) VALUES (0, ?)');
  const sockets = new Set<Socket>();
  let closed = false;
  let timer: TimerHandle | undefined;

  const health = (): Health => {
    const row = readHealth.get();
    return row ? (JSON.parse(String(row['data'])) as Health) : HEALTHY;
  };
  const save = (next: Health) => void writeHealth.run(JSON.stringify(next));

  function usage() {
    const now = clock.now();
    const recent = runs
      .all(now - 25 * HOUR)
      .map((r) => ({ at: Number(r['at']), usd: Number(r['usd']) }));
    const today = dayOf(now);
    const runsThisHour = recent.filter((r) => r.at > now - HOUR).length;
    const usdToday = recent.reduce((sum, r) => (dayOf(r.at) === today ? sum + r.usd : sum), 0);
    const capped = runsThisHour >= MAX_TRIAGE_RUNS_PER_HOUR || usdToday >= MAX_TRIAGE_USD_PER_DAY;
    return { runsThisHour, usdToday, capped };
  }

  async function ask(request: TriageRequest): Promise<TriageReply> {
    const socket = createConnection(config.triageSocketPath ?? DEFAULT_TRIAGE_SOCKET_PATH);
    sockets.add(socket);
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', (error) => reject(new Unreachable(error.message)));
        socket.once('close', () => reject(new Unreachable('closed')));
      });
      const lost = new Promise<never>((_, reject) => {
        socket.once('close', () => reject(new Error('the triage unit hung up')));
        timer = setTimeout(() => reject(new Error('the triage unit timed out')), REPLY_TIMEOUT_MS);
      });
      const unit = client(triageUnitContract, connect(streamTransport(socket, socket)));
      return triageReplySchema.parse(await Promise.race([unit.run(request), lost]));
    } finally {
      clearTimeout(timer);
      socket.on('error', () => {});
      socket.destroy();
      sockets.delete(socket);
    }
  }

  /**
   * A failure must be able to clear while nobody writes to Lucas: E-06 alarms on `error`. A usage
   * limit clears by its own time. This also runs while the factory is paused, as the host checks do.
   */
  function recheckLater(lastUsd = 0): void {
    timer?.dispose();
    const { error } = health();
    if (error === null || error === 'rate_limited') return;
    // At what the last run cost, checks alone spend at most half the daily budget.
    const affordable = (lastUsd / (MAX_TRIAGE_USD_PER_DAY / 2)) * 24 * HOUR;
    timer = clock.schedule(Math.max(RECHECK_MS, affordable), () => void recheck(), { unref: true });
  }

  async function recheck(): Promise<void> {
    try {
      await run(RECHECK);
    } catch (error) {
      process.stderr.write(`triage check failed: ${String(error)}\n`);
    }
    // It was capped or it threw, so it did not plan the next one.
    if (!closed && !timer?.active) recheckLater();
  }

  const run: TriageModel['run'] = async (request) => {
    const now = clock.now();
    if (health().retryAt > now) return err('rate_limited');
    if (usage().capped) return err('capped');
    prune.run(now - 48 * HOUR);
    // Charged in full before it starts, so a crash or a second caller cannot get past the cap.
    const id = begin.run(now, MAX_TRIAGE_USD_PER_RUN).lastInsertRowid;

    let usd = MAX_TRIAGE_USD_PER_RUN;
    let outcome: TriageReply['outcome'] = { ok: false, error: 'failed', retryAt: null };
    try {
      const reply = await ask(request);
      if (closed) return err('failed');
      usd = reply.usd;
      charge.run(usd, id);
      outcome = reply.outcome;
    } catch (error) {
      if (closed) return err('failed');
      if (error instanceof Unreachable) {
        usd = 0;
        cancel.run(id);
      }
    }

    const before = health();
    const at = clock.now();
    if (outcome.ok) {
      save({ ...HEALTHY, lastOkAt: at });
      timer?.dispose();
      return ok(outcome.verdict);
    }
    const { error, retryAt } = outcome;
    save({
      lastOkAt: before.lastOkAt,
      consecutiveFailures: before.consecutiveFailures + 1,
      error: error === 'failed' ? 'unavailable' : error,
      retryAt:
        error === 'rate_limited'
          ? Math.min(Math.max(retryAt ?? at + BACK_OFF_MS, at + 60_000), at + MAX_BACK_OFF_MS)
          : 0,
    });
    recheckLater(usd);
    return err(error);
  };

  recheckLater(); // the failure may be from before a restart

  return {
    run,
    status() {
      const { retryAt, ...rest } = health();
      const over = rest.error === 'rate_limited' && retryAt <= clock.now();
      return { ...usage(), ...rest, error: over ? null : rest.error };
    },
    dispose() {
      closed = true;
      timer?.dispose();
      for (const socket of sockets) socket.destroy();
      db.close();
    },
  };
}
