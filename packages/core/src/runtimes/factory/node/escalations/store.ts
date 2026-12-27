import type { Nonce } from '../../api/devices';
/** The escalation lifecycle's storage in `factory.db`. */
import { type EscalationRecord, type EscalationStore } from '../../api/lifecycle';
import { openFactoryDb } from '../db';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS escalations (
    id TEXT PRIMARY KEY, state TEXT NOT NULL, closed_at INTEGER, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS escalations_state ON escalations (state);
  CREATE TABLE IF NOT EXISTS nonces (
    nonce TEXT PRIMARY KEY, request_id TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS destructive_answers (at INTEGER NOT NULL);
`;

export function createSqliteEscalationStore(stateDir: string): EscalationStore {
  const db = openFactoryDb(stateDir, SCHEMA);
  const byId = db.prepare('SELECT data FROM escalations WHERE id = ?');
  // An upsert keeps the rowid, so rows stay in creation order.
  const upsert = db.prepare(
    `INSERT INTO escalations (id, state, closed_at, data) VALUES (?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       state = excluded.state, closed_at = excluded.closed_at, data = excluded.data`
  );
  const nonceBy = db.prepare('SELECT data FROM nonces WHERE nonce = ?');
  const insertNonce = db.prepare(
    `INSERT INTO nonces (nonce, request_id, data) VALUES (?, ?, ?)
     ON CONFLICT (nonce) DO UPDATE SET data = excluded.data`
  );
  const answersSince = db.prepare('SELECT count(*) AS n FROM destructive_answers WHERE at > ?');
  const addAnswer = db.prepare('INSERT INTO destructive_answers (at) VALUES (?)');
  const oldRows = 'SELECT id FROM escalations WHERE closed_at < ?';
  const pruneNonces = db.prepare(`DELETE FROM nonces WHERE request_id IN (${oldRows})`);
  const pruneRows = db.prepare('DELETE FROM escalations WHERE closed_at < ?');
  const pruneAnswers = db.prepare('DELETE FROM destructive_answers WHERE at < ?');

  const parse = <T>(row: unknown): T => JSON.parse((row as { data: string }).data) as T;

  return {
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    get(id) {
      const row = byId.get(id);
      return row ? parse<EscalationRecord>(row) : undefined;
    },
    put(record) {
      const { id, state, settledAt, expiresAt } = record.escalation;
      const closedAt = state === 'open' || state === 'answered' ? null : (settledAt ?? expiresAt);
      upsert.run(id, state, closedAt, JSON.stringify(record));
    },
    inStates(states, last) {
      const marks = states.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT data FROM escalations WHERE state IN (${marks}) ORDER BY rowid DESC LIMIT ?`
        )
        .all(...states, last ?? -1);
      return rows.reverse().map((row) => parse<EscalationRecord>(row));
    },
    nonce(value) {
      const row = nonceBy.get(value);
      return row ? parse<Nonce>(row) : undefined;
    },
    putNonce: (nonce) => void insertNonce.run(nonce.nonce, nonce.requestId, JSON.stringify(nonce)),
    dropNonces(requestId) {
      if (requestId === undefined) db.exec('DELETE FROM nonces');
      else db.prepare('DELETE FROM nonces WHERE request_id = ?').run(requestId);
    },
    destructiveAnswersSince: (at) => Number(answersSince.get(at)?.['n']),
    addDestructiveAnswer: (at) => void addAnswer.run(at),
    prune(before) {
      pruneNonces.run(before);
      pruneRows.run(before);
      pruneAnswers.run(before);
    },
    close: () => db.close(),
  };
}
