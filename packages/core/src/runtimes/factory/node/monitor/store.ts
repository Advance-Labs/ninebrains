/** The monitor's rows in `factory.db`: its config, one cursor per source and the events already seen. */
import type { FactoryEvent } from '../../api/events';
import { openFactoryDb } from '../db';

/** Since a source last returned the event: a quiet one returns its newest on every poll. */
const SEEN_RETENTION_MS = 30 * 24 * 3_600_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS monitor (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS monitor_seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

export type MonitorStore = ReturnType<typeof createMonitorStore>;

export function createMonitorStore(stateDir: string, now: () => number) {
  const db = openFactoryDb(stateDir, SCHEMA);
  const read = db.prepare('SELECT data FROM monitor WHERE key = ?');
  const write = db.prepare('INSERT OR REPLACE INTO monitor (key, data) VALUES (?, ?)');
  const remove = db.prepare('DELETE FROM monitor WHERE key = ?');
  const seen = db.prepare('SELECT 1 FROM monitor_seen WHERE id = ?');
  const see = db.prepare('INSERT OR REPLACE INTO monitor_seen (id, at) VALUES (?, ?)');
  const prune = db.prepare('DELETE FROM monitor_seen WHERE at < ?');

  return {
    /** Undefined when absent. */
    get(key: string): unknown {
      const row = read.get(key);
      return row && JSON.parse(String(row['data']));
    },
    set: (key: string, value: unknown) => void write.run(key, JSON.stringify(value)),
    clear: (key: string) => void remove.run(key),
    /**
     * Emits what was never seen, then saves the cursor and the ids together. A crash or a throwing
     * listener in between delivers the same events again, never none.
     */
    deliver(
      source: string,
      events: FactoryEvent[],
      cursor: unknown,
      emit: (event: FactoryEvent) => void
    ): void {
      const fresh = new Map(events.filter((e) => !seen.get(e.id)).map((e) => [e.id, e]));
      for (const event of fresh.values()) emit(event);
      db.exec('BEGIN IMMEDIATE');
      try {
        const at = now();
        for (const { id } of events) see.run(id, at);
        prune.run(at - SEEN_RETENTION_MS);
        write.run(source, JSON.stringify(cursor));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
