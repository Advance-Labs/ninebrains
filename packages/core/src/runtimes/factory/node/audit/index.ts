/**
 * Owner: E-01 (the append-only audit log). One JSON object per line, appended with `O_APPEND` and
 * never rewritten, and reopened for every entry because a root timer rotates it on a host.
 *
 * `auditLogPath` (`EMDASH_WS_AUDIT_LOG_PATH`, set by the host image) names a file root made
 * `chattr +a`. It is never created here: a file the factory made could also be rewritten by it.
 */
import { appendFileSync, closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditLog } from '../../api/ports';
import type { HostDeps } from '../../api/services';

export function createAudit({ config }: HostDeps): AuditLog {
  const hostPath = config.auditLogPath;
  if (hostPath) {
    const write = (text: string) => {
      const fd = openSync(hostPath, constants.O_WRONLY | constants.O_APPEND); // no O_CREAT
      try {
        appendFileSync(fd, text);
      } finally {
        closeSync(fd);
      }
    };
    write(''); // a missing or read-only log stops the start
    return { append: (entry) => write(`${JSON.stringify(entry)}\n`) };
  }
  if (!config.stateDir) throw new Error('the factory state dir is not set');
  const dir = join(config.stateDir, 'audit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'audit.jsonl');
  return {
    append: (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
  };
}
