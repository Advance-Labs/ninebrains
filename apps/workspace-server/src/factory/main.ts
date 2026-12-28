/**
 * The factory process: the host runtime plus its own status socket (contracts §3.6, R4-25). The
 * gateway (`./gateway`, N-03's) starts here; the placeholder leaves nothing reachable from the network.
 */
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { heartbeatSchema, monitorStatusSchema } from '@emdash/core/runtimes/factory/api';
import { createFactoryRuntime } from '@emdash/core/runtimes/factory/node';
import { createController, defineContract, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { FactoryConfig } from '../config';
import { EXPIRE_ESCALATIONS_MARKER } from '../daemon/host-databases';
import { serveSocket } from '../wire/serve-socket';
import { startGateway } from './gateway';

export const FACTORY_DB_SCHEMA_VERSION = 1;

const healthSchema = z.object({ version: z.string(), uptimeMs: z.number() });

/** `health` and `doctor` status only. */
export const factoryStatusContract = defineContract({
  health: procedure({ input: z.void().optional(), output: healthSchema }),
  doctor: procedure({
    input: z.void().optional(),
    output: healthSchema.extend({
      schemaVersion: z.number(),
      paused: z.boolean(),
      heartbeat: heartbeatSchema,
      monitor: monitorStatusSchema,
    }),
  }),
});

export interface FactoryOptions {
  stateDir: string;
  socketPath: string;
  appVersion: string;
  uid?: number;
  config?: FactoryConfig;
}

export async function startFactory({
  stateDir,
  socketPath,
  appVersion,
  uid = process.getuid?.(),
  config,
}: FactoryOptions): Promise<{ dispose(): Promise<void> }> {
  if (uid === 0) throw new Error('the factory refuses to run as root; run it as nbfactory');

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  checkSchemaVersion(join(stateDir, 'factory.db'));

  const socketDir = dirname(socketPath);
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  await chmod(socketDir, 0o700); // before listening, so the socket is never reachable by others

  const hostConfig = {
    ...config,
    stateDir,
    appVersion,
    schemaVersion: FACTORY_DB_SCHEMA_VERSION,
  };
  const runtime = createFactoryRuntime({ config: hostConfig });
  // Left by a rollback (O-06): nothing open or answered before it is served to anyone.
  const expireMarker = join(stateDir, EXPIRE_ESCALATIONS_MARKER);
  if (existsSync(expireMarker)) {
    runtime.escalations.expireAllOpen();
    await rm(expireMarker);
  }
  const startedAt = Date.now();
  const health = () => ({ version: appVersion, uptimeMs: Date.now() - startedAt });
  const controller = createController(factoryStatusContract, {
    health,
    doctor: () => ({
      ...health(),
      schemaVersion: FACTORY_DB_SCHEMA_VERSION,
      paused: runtime.heartbeat.current().paused,
      heartbeat: runtime.heartbeat.current(),
      monitor: runtime.monitor.status(),
    }),
  });

  const socket = await serveSocket(controller, { socketPath });
  await chmod(socketPath, 0o600);
  const gateway = await startGateway(runtime, hostConfig);

  return {
    async dispose() {
      await gateway.dispose();
      await socket.dispose();
      await runtime.dispose();
    },
  };
}

/** `meta(schema_version)`: a database from a newer server is never opened for writing. */
export function checkSchemaVersion(path: string): void {
  // Loaded here so the other commands do not print Node's experimental-SQLite warning.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(
      String(FACTORY_DB_SCHEMA_VERSION)
    );
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    refuseNewer(row);
  } finally {
    db.close();
  }
}

/** `factory --check`: whether this version can run on the database, without changing it. */
export function checkFactoryDb(stateDir: string): void {
  const path = join(stateDir, 'factory.db');
  if (!existsSync(path)) return;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    refuseNewer(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get());
  } finally {
    db.close();
  }
}

function refuseNewer(row: Record<string, unknown> | undefined): void {
  if (Number(row?.['value']) > FACTORY_DB_SCHEMA_VERSION) {
    throw new Error('factory.db is from a newer version; upgrade or roll back the server');
  }
}
