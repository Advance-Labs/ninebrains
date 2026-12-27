import { startFactory } from '../factory/main';
import type { FactoryCommand } from './types';

export const DEFAULT_FACTORY_STATE_DIR = '/var/lib/ninebrains-factory/state';
/** The append-only file the host image makes (O-01) and names in `EMDASH_WS_AUDIT_LOG_PATH`. */
export const DEFAULT_AUDIT_LOG_PATH = '/var/log/ninebrains-audit/audit.log';
export const DEFAULT_FACTORY_SOCKET_PATH = '/run/ninebrains-factory/status.sock';

/** Runs the factory runtime; its systemd unit runs this as `nbfactory`. Off unless enabled. */
export const run: FactoryCommand = async ({ factory, appVersion }) => {
  if (!factory?.enabled) {
    throw new Error('the factory is disabled; set EMDASH_WS_FACTORY_ENABLED=true');
  }
  const socketPath = factory.factorySocketPath ?? DEFAULT_FACTORY_SOCKET_PATH;
  const handle = await startFactory({
    stateDir: factory.factoryStateDir ?? DEFAULT_FACTORY_STATE_DIR,
    socketPath,
    appVersion,
    config: factory,
  });
  process.stderr.write(`factory status socket listening at ${socketPath}\n`);
  return handle;
};
