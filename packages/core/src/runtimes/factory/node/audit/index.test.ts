import { appendFileSync, chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../api/canonical';
import type { AuditEntry } from '../../api/ports';
import { createAudit } from './index';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nba-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (type: AuditEntry['type'], eventId: string): AuditEntry => ({
  at: 1,
  type,
  deviceId: null,
  requestId: null,
  bindingHash: null,
  detail: canonicalJson({ endpoint: 'POST https://x.example', eventId, target: { thread: '1' } }),
});

describe('audit log: which events were sent', () => {
  it('finds whole ids in `send` entries only, also in a rotated part', () => {
    const path = join(dir, 'audit.log');
    writeFileSync(path, '');
    const config = { stateDir: dir, auditLogPath: path };
    const audit = createAudit({ clock: createManualClock(0), config });
    const odd = 'slack:C1:1.2:"quoted\\"';
    audit.append(entry('send', 'github:1:2'));
    audit.append(entry('send', odd));
    audit.append(entry('settle', 'github:9:9'));
    renameSync(path, `${path}.20270101T000000Z`);
    writeFileSync(path, '{"check":1}\n');
    expect(audit.wasSent!('github:1:2')).toBe(true);
    expect(audit.wasSent!(odd)).toBe(true);
    expect(audit.wasSent!('github:1')).toBe(false);
    expect(audit.wasSent!('github:9:9')).toBe(false);
  });

  it('counts a line a crash cut short, and throws when the log cannot be read', () => {
    const audit = createAudit({ clock: createManualClock(0), config: { stateDir: dir } });
    expect(audit.wasSent!('github:1:2')).toBe(false);
    const path = join(dir, 'audit', 'audit.jsonl');
    appendFileSync(path, JSON.stringify(entry('send', 'github:1:2')).slice(0, -8));
    audit.append(entry('settle', 'x'));
    expect(audit.wasSent!('github:1:2')).toBe(true);
    if (process.getuid?.() === 0) return;
    chmodSync(path, 0o200);
    expect(() => audit.wasSent!('github:1:2')).toThrow();
  });
});
