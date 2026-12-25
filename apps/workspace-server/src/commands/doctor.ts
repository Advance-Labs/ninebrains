import { newestCatalogBackup } from '../daemon/catalog-backup';
import type { FactoryCommand } from './types';

/** Reports the newest `catalog.db` backup's age; O-06 adds the other host checks. */
export const run: FactoryCommand = async ({ factory }) => {
  if (!factory?.backupTarget) {
    process.stdout.write('catalog backup: not configured (EMDASH_WS_BACKUP_TARGET)\n');
    return;
  }
  const newest = await newestCatalogBackup(factory.backupTarget);
  if (!newest) {
    process.stdout.write(`catalog backup: none in ${factory.backupTarget}\n`);
    return;
  }
  const hours = Math.floor((Date.now() - newest.takenAt.getTime()) / 3_600_000);
  process.stdout.write(`catalog backup: newest is ${hours} h old (${newest.path})\n`);
};
