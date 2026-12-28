import { chmod } from 'node:fs/promises';
import {
  createFileSecretStore,
  createTriageUnit,
  DEFAULT_TRIAGE_SOCKET_PATH,
} from '@emdash/core/runtimes/factory/node';
import { serveSocket } from '../wire/serve-socket';
import type { FactoryCommand } from './types';

/** Both seeded by the host image. */
const SECRETS_DIR = '/var/lib/ninebrains-triage/secrets';
const CLAUDE_PATH = '/opt/ninebrains/versions/current/tools/bin/claude';

export interface TriageOptions {
  socketPath: string;
  secretsDir?: string;
  claudePath?: string;
  uid?: number;
}

export async function startTriage({
  socketPath,
  secretsDir = SECRETS_DIR,
  claudePath = CLAUDE_PATH,
  uid = process.getuid?.(),
}: TriageOptions): Promise<{ dispose(): Promise<void> }> {
  if (uid === 0) throw new Error('triage refuses to run as root; run it as nbtriage');
  const unit = createTriageUnit({
    claudePath,
    secrets: createFileSecretStore({
      dir: secretsDir,
      credentialsDirectory: process.env['CREDENTIALS_DIRECTORY'],
    }),
  });
  const socket = await serveSocket(unit.controller, { socketPath });
  // The unit's 0750 runtime directory already keeps others out; its group holds only the factory.
  await chmod(socketPath, 0o660);
  return {
    async dispose() {
      unit.dispose();
      await socket.dispose();
    },
  };
}

/** Runs the triage unit; its systemd unit runs this as `nbtriage`. */
export const run: FactoryCommand = async ({ factory }) => {
  const socketPath = factory?.triageSocketPath ?? DEFAULT_TRIAGE_SOCKET_PATH;
  const handle = await startTriage({ socketPath });
  process.stderr.write(`triage socket listening at ${socketPath}\n`);
  return handle;
};
