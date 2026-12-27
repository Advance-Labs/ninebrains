/** Owner: P-04. Proposals in `factory.db`. Only the desktop's Start turns one into a job (J-05). */
import { err, ok } from '@emdash/shared';
import type { Proposal } from '../../api/events';
import type { HostDeps, ProposalService } from '../../api/services';
import { openFactoryDb } from '../db';

const SCHEMA = `CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, data TEXT NOT NULL);`;

export function createProposals({ config }: HostDeps): Required<ProposalService> {
  const db = openFactoryDb(config.stateDir, SCHEMA);
  // Never replaced: a later event must not reopen what was consumed or dismissed.
  const insert = db.prepare('INSERT OR IGNORE INTO proposals (id, data) VALUES (?, ?)');
  const all = db.prepare('SELECT data FROM proposals ORDER BY rowid');
  const one = db.prepare('SELECT data FROM proposals WHERE id = ?');
  const update = db.prepare('UPDATE proposals SET data = ? WHERE id = ?');
  const parse = (row: Record<string, unknown>) => JSON.parse(String(row['data'])) as Proposal;

  return {
    add: (proposal) => void insert.run(proposal.id, JSON.stringify(proposal)),
    list: () => all.all().map(parse),
    settle(id, state) {
      const row = one.get(id);
      if (!row) return err({ type: 'not_found' });
      const proposal = parse(row);
      if (proposal.state === state) return ok(proposal);
      if (proposal.state !== 'open') return err({ type: 'not_settleable' });
      const next = { ...proposal, state };
      update.run(JSON.stringify(next), id);
      return ok(next);
    },
    dispose: () => db.close(),
  };
}
