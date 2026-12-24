/**
 * Owner: E-07 (fleet and digest). Rows are still C0-C's in-memory projection; E-01 keeps the digest
 * lines in `factory.db` for 30 days.
 */
import { randomToken } from '../../api/canonical';
import type { DigestItem } from '../../api/events';
import { createInMemoryFleet } from '../../api/fakes/services';
import { CLOSED_RETENTION_MS } from '../../api/lifecycle';
import type { EscalationService, FleetService, ServiceDeps } from '../../api/services';
import { openFactoryDb } from '../db';

export function createFleet(deps: ServiceDeps & { escalations: EscalationService }): FleetService {
  const db = openFactoryDb(
    deps.config.stateDir,
    'CREATE TABLE IF NOT EXISTS digest (at INTEGER NOT NULL, data TEXT NOT NULL);'
  );
  const insert = db.prepare('INSERT INTO digest (at, data) VALUES (?, ?)');
  const prune = db.prepare('DELETE FROM digest WHERE at < ?');
  const since = db.prepare('SELECT data FROM digest WHERE at >= ? ORDER BY rowid');

  return {
    ...createInMemoryFleet(deps),
    addDigest(item) {
      const at = deps.clock.now();
      prune.run(at - CLOSED_RETENTION_MS);
      insert.run(at, JSON.stringify({ ...item, id: randomToken(16), at }));
    },
    digest(from) {
      const oldest = Math.max(from, deps.clock.now() - CLOSED_RETENTION_MS);
      return since.all(oldest).map((row) => JSON.parse(String(row['data'])) as DigestItem);
    },
    dispose: () => db.close(),
  };
}
