/**
 * Owner: E-01 (the append-only audit log). One JSON object per line, appended with `O_APPEND` and
 * never rewritten, and reopened for every entry because a root timer rotates it on a host.
 *
 * `auditLogPath` (`EMDASH_WS_AUDIT_LOG_PATH`, set by the host image) names a file root made
 * `chattr +a`. It is never created here: a file the factory made could also be rewritten by it.
 */
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { canonicalJson } from '../../api/canonical';
import type { AuditLog } from '../../api/ports';
import type { HostDeps } from '../../api/services';

/**
 * Rotated parts are `<name>.<time>` next to the log (O-01). The log is read before they are listed,
 * so a rotation in between hides nothing. Lines are matched as text: a line cut short by a crash
 * still counts.
 * ponytail: reads every part on each send; index the ids if the log ever gets large.
 */
function wasSentIn(path: string): (eventId: string) => boolean {
  return (eventId) => {
    // The id as it stands inside `detail`, which is JSON within JSON.
    const id = JSON.stringify(canonicalJson({ eventId })).slice(2, -2);
    const has = (file: string) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => line.includes('"type":"send"') && line.includes(id));
    if (existsSync(path) && has(path)) return true;
    const dir = dirname(path);
    return readdirSync(dir)
      .filter((name) => name.startsWith(`${basename(path)}.`))
      .some((name) => has(join(dir, name)));
  };
}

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
    return {
      append: (entry) => write(`${JSON.stringify(entry)}\n`),
      wasSent: wasSentIn(hostPath),
    };
  }
  if (!config.stateDir) throw new Error('the factory state dir is not set');
  const dir = join(config.stateDir, 'audit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'audit.jsonl');
  return {
    append: (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
    wasSent: wasSentIn(path),
  };
}
