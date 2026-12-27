import { finishOnSignals, requireRoot, systemHost } from '../daemon/host-system';
import { describe, rollback } from '../daemon/host-upgrade';
import type { FactoryCommand } from './types';

/** `rollback`: the version and databases from before the last upgrade (O-06), with sudo. */
export const run: FactoryCommand = async ({ args = [] }) => {
  if (args.length > 0) throw new Error('usage: rollback');
  requireRoot('rollback');
  finishOnSignals();
  const host = systemHost();
  host.log(describe(await rollback(host)));
};
