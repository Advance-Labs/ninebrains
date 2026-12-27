import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createAudit, createDevices } from '@emdash/core/runtimes/factory/node';
import { systemClock } from '@emdash/shared/scheduling';
import type { WorkspaceServerConfig } from '../config';
import { checkSchemaVersion } from '../factory/main';
import { DEFAULT_FACTORY_STATE_DIR } from './factory';
import type { FactoryCommand } from './types';

/** `authorize-desktop <key> [label]`, run by `admin` with sudo. The only way a desktop is added. */
export const run: FactoryCommand = async (config) => {
  const { id, label } = await authorizeDesktop(config);
  process.stdout.write(`authorized desktop "${label}" (${id})\n`);
};

export async function authorizeDesktop({ args = [], factory = {} }: WorkspaceServerConfig) {
  const [publicKey, label = 'Desktop', ...extra] = args;
  if (!publicKey || extra.length > 0) throw new Error('usage: authorize-desktop <key> [label]');
  if (!(await isEd25519Key(publicKey))) {
    throw new Error('that is not a desktop key; copy it from Machines in the desktop app');
  }
  if (label.length > 40 || /\p{Cc}/u.test(label)) {
    throw new Error('the label must be at most 40 characters on one line');
  }

  const stateDir = factory.factoryStateDir ?? DEFAULT_FACTORY_STATE_DIR;
  const owner = await stat(stateDir).catch(() => {
    throw new Error(`no factory state in ${stateDir}; install and start the factory first`);
  });
  // Under sudo, become the factory's user first: a file root made would stop the factory.
  if (process.getuid?.() === 0 && owner.uid !== 0) {
    process.setgroups?.([owner.gid]);
    process.setgid?.(owner.gid);
    process.setuid?.(owner.uid);
  }
  checkSchemaVersion(join(stateDir, 'factory.db'));

  const deps = { clock: systemClock, config: { ...factory, stateDir } };
  const refuse = { registration: async () => null, assertion: async () => false };
  const devices = createDevices({ ...deps, audit: createAudit(deps), verifier: refuse });
  try {
    return devices.authorizeDesktop(publicKey, label);
  } finally {
    await devices.dispose?.();
  }
}

/** One spelling only: the key is also the device's id. */
async function isEd25519Key(text: string): Promise<boolean> {
  const raw = Buffer.from(text, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== text) return false;
  return await globalThis.crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify']).then(
    () => true,
    () => false
  );
}
