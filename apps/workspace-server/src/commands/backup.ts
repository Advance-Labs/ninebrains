import { parseArgs } from 'node:util';
import { backupCatalog, DEFAULT_BACKUP_KEEP } from '../daemon/catalog-backup';
import { workspaceServerRuntimePaths } from '../runtime/paths';
import type { FactoryCommand } from './types';

/** `backup [--keep <n>]`: `catalog.db` only (R5-11), run daily by `dev`'s timer. */
export const run: FactoryCommand = async ({ factory, serve, args }) => {
  const { values } = parseArgs({ args: args ?? [], options: { keep: { type: 'string' } } });
  const keep = values.keep === undefined ? DEFAULT_BACKUP_KEEP : Number(values.keep);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a positive integer');
  if (!factory?.backupTarget) throw new Error('set EMDASH_WS_BACKUP_TARGET to the backup folder');

  const socketPath = serve.kind === 'socket' ? serve.path : undefined;
  const file = await backupCatalog({
    databasePath: workspaceServerRuntimePaths(socketPath).catalogDatabase,
    targetDir: factory.backupTarget,
    keep,
  });
  process.stdout.write(`catalog backed up to ${file}\n`);
};
