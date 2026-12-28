import { runDoctor, printAuditLog } from '../daemon/host-doctor';
import { requireRoot, systemHost } from '../daemon/host-system';
import type { FactoryCommand } from './types';

/**
 * `doctor [--audit]`: the one entry point for looking at the host (O-06), with sudo. It looks for
 * backups where `backup` writes them: `EMDASH_WS_BACKUP_TARGET`, or else the image's shared folder.
 */
export const run: FactoryCommand = async ({ args = [], factory }) => {
  const audit = args[0] === '--audit';
  if (args.length > (audit ? 1 : 0)) throw new Error('usage: doctor [--audit]');
  requireRoot('doctor');
  // Shorter than a check's deadline, so nothing is left running after the report.
  const host = systemHost({ command: 20_000, dev: 20_000 });
  if (factory?.backupTarget) host.paths = { ...host.paths, backups: factory.backupTarget };
  if (audit) return printAuditLog(host);
  if (!(await runDoctor(host))) process.exitCode = 1;
};
