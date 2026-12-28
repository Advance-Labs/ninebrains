/** Devices, their pairings and pending registrations in `factory.db`. Tokens are only ever hashes. */
import type { DeviceRecord, DeviceStore, PairingRecord } from '../../api/device-lifecycle';
import { openFactoryDb } from '../db';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS phone_pairings (code_hash TEXT PRIMARY KEY, data TEXT NOT NULL);
`;

export function createSqliteDeviceStore(stateDir: string): DeviceStore {
  const db = openFactoryDb(stateDir, SCHEMA);
  const deviceBy = db.prepare('SELECT data FROM devices WHERE id = ?');
  const devices = db.prepare('SELECT data FROM devices ORDER BY rowid');
  // An upsert keeps the rowid, so devices stay in the order they were added.
  const putDevice = db.prepare(
    `INSERT INTO devices (id, data) VALUES (?, ?)
     ON CONFLICT (id) DO UPDATE SET data = excluded.data`
  );
  const pairingBy = db.prepare('SELECT data FROM phone_pairings WHERE code_hash = ?');
  const pairings = db.prepare('SELECT data FROM phone_pairings');
  const putPairing = db.prepare(
    'INSERT OR REPLACE INTO phone_pairings (code_hash, data) VALUES (?, ?)'
  );
  const dropPairing = db.prepare('DELETE FROM phone_pairings WHERE code_hash = ?');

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
      const row = deviceBy.get(id);
      return row ? parse<DeviceRecord>(row) : undefined;
    },
    all: () => devices.all().map((row) => parse<DeviceRecord>(row)),
    put: (record) => void putDevice.run(record.device.id, JSON.stringify(record)),
    pairing(codeHash) {
      const row = pairingBy.get(codeHash);
      return row ? parse<PairingRecord>(row) : undefined;
    },
    pairings: () => pairings.all().map((row) => parse<PairingRecord>(row)),
    putPairing: (pairing) => void putPairing.run(pairing.codeHash, JSON.stringify(pairing)),
    dropPairing: (codeHash) => void dropPairing.run(codeHash),
    close: () => db.close(),
  };
}
