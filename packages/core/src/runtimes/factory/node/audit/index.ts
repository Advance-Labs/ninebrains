/**
 * Owner: E-01 (the append-only audit log). One JSON object per line, appended with `O_APPEND` and
 * never rewritten. On a host O-01 creates the file `chattr +a` and a root timer rotates it, so it is
 * reopened for every entry.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditLog } from '../../api/ports';
import type { HostDeps } from '../../api/services';

export function createAudit({ config }: HostDeps): AuditLog {
  if (!config.stateDir) throw new Error('the factory state dir is not set');
  const dir = join(config.stateDir, 'audit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'audit.jsonl');
  return {
    append: (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
  };
}
