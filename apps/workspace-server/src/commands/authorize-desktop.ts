import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createAudit, createDevices } from '@emdash/core/runtimes/factory/node';
import { systemClock } from '@emdash/shared/scheduling';
import type { WorkspaceServerConfig } from '../config';
import { checkSchemaVersion } from '../factory/main';
import { DEFAULT_AUDIT_LOG_PATH, DEFAULT_FACTORY_STATE_DIR } from './factory';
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
  const forFactoryUser = process.getuid?.() === 0 && owner.uid !== 0;
  if (forFactoryUser) {
    process.setgroups?.([owner.gid]);
    process.setgid?.(owner.gid);
    process.setuid?.(owner.uid);
  }
  checkSchemaVersion(join(stateDir, 'factory.db'));

  // sudo drops EMDASH_WS_*. On a host the entry goes to the append-only log or nothing is added; only
  // a dev or test state dir may keep its log inside itself, where the factory could rewrite it.
  const onHost = forFactoryUser || resolve(stateDir) === resolve(DEFAULT_FACTORY_STATE_DIR);
  const auditLogPath = factory.auditLogPath ?? (onHost ? DEFAULT_AUDIT_LOG_PATH : undefined);
  const deps = { clock: systemClock, config: { ...factory, stateDir, auditLogPath } };
  const audit = openAudit(deps);
  const refuse = { registration: async () => null, assertion: async () => false };
  const devices = createDevices({ ...deps, audit, verifier: refuse });
  try {
    return devices.authorizeDesktop(publicKey, label);
  } finally {
    await devices.dispose?.();
  }
}

function openAudit(deps: Parameters<typeof createAudit>[0]) {
  try {
    return createAudit(deps);
  } catch (error) {
    const path = deps.config.auditLogPath ?? 'in the state dir';
    throw new Error(
      `cannot write the audit log ${path}, so no desktop was authorized; if the log is elsewhere, set EMDASH_WS_AUDIT_LOG_PATH`,
      { cause: error }
    );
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
