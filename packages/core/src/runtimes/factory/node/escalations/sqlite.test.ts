import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { createEscalations } from '.';
import type { AuditLog, VerdictBinding } from '../../api';
import { describeFactoryRules, permissionInput } from '../../testing/rules';
import { createAudit } from '../audit';
import { createFleet } from '../fleet';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-db-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// The C0-C rules suite, unchanged, over SQLite and the file audit log.
const inDir = <D extends { config: { stateDir: string } }, T>(create: (deps: D) => T) => {
  return (deps: D) => create({ ...deps, config: { stateDir: tempDir() } });
};
describeFactoryRules({
  parts: {
    audit: inDir(createAudit),
    escalations: inDir(createEscalations),
    fleet: inDir(createFleet),
  },
});

const DAY = 24 * 3_600_000;
const desktop = { role: 'desktop' as const, deviceId: 'mac' };
const phone = { role: 'phone' as const, deviceId: 'phone' };
const proof = { authenticatorData: 'a', clientDataJSON: 'c', signature: 's' };
const accept = async () => true;

function host(stateDir = tempDir(), clock = new ManualClock(1_000_000), audit?: AuditLog) {
  const config = { stateDir };
  const log = audit ?? createAudit({ clock, config });
  const escalations = createEscalations({ clock, config, audit: log, onDigest: () => {} });
  const publish = async (toolCallId = 't1') => {
    const result = await escalations.publish(desktop, permissionInput(toolCallId));
    if (!result.success) throw new Error(result.error.type);
    return result.data.id;
  };
  const bind = (id: string, choiceId = 'allow-once'): VerdictBinding => {
    const opened = escalations.open(phone.deviceId, id);
    if (!opened.success) throw new Error(opened.error.type);
    const { escalation, nonce } = opened.data;
    return {
      requestId: id,
      choiceId,
      bindingHash: escalation.bindingHash,
      revision: escalation.revision,
      deviceId: phone.deviceId,
      expiresAt: nonce.expiresAt,
      nonce: nonce.nonce,
    };
  };
  const answer = (binding: VerdictBinding) => escalations.answer(phone, { binding, proof }, accept);
  const auditLines = () =>
    readFileSync(join(stateDir, 'audit', 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; requestId: string });
  return { stateDir, clock, escalations, publish, bind, answer, auditLines };
}

describe('SQLite escalation store', () => {
  it('takes one of two racing answers, with one audit entry and one consumed nonce', async () => {
    const h = host();
    const id = await h.publish();
    const [first, second] = [h.bind(id), h.bind(id, 'deny')];
    const results = await Promise.all([h.answer(first), h.answer(second)]);
    // Either may win: their hashes are computed off the main thread and can finish in any order.
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.find((r) => !r.success)).toMatchObject({ error: { type: 'already_answered' } });
    expect(h.auditLines().map((l) => l.type)).toEqual(['verdict']);
    expect(await h.answer(first)).toMatchObject({ error: { type: 'already_answered' } });
  });

  it('keeps a used nonce used and replays verdicts on subscribe after a restart', async () => {
    const before = host();
    const answered = await before.publish('t1');
    const expired = await before.publish('t2');
    const later = before.bind(expired, 'later');
    await before.answer(later);
    await before.answer(before.bind(answered));
    await before.clock.advanceBy(10 * 60_000);
    before.escalations.sweep();
    before.escalations.dispose?.();

    const after = host(before.stateDir, new ManualClock(before.clock.now()));
    for (let subscribe = 0; subscribe < 2; subscribe++) {
      expect(after.escalations.verdicts(desktop.deviceId)).toEqual([
        expect.objectContaining({ id: answered, choiceId: 'allow-once', expired: false }),
        expect.objectContaining({ id: expired, choiceId: null, expired: true }),
      ]);
    }
    const fresh = await after.publish('t3');
    expect(await after.answer({ ...later, requestId: fresh })).toMatchObject({
      error: { type: 'stale_binding' },
    });
    const used = after.bind(fresh, 'later');
    await after.answer(used);
    expect(await after.answer(used)).toMatchObject({ error: { type: 'nonce_used' } });
    after.escalations.dispose?.();

    const again = host(before.stateDir, new ManualClock(before.clock.now()));
    expect(await again.answer(used)).toMatchObject({ error: { type: 'nonce_used' } });
  });

  it('rolls the answer and the nonce back when the audit append fails', async () => {
    let broken = true;
    const h = host(tempDir(), new ManualClock(1_000_000), {
      append: () => {
        if (broken) throw new Error('disk full');
      },
    });
    const id = await h.publish();
    const binding = h.bind(id);
    await expect(h.answer(binding)).rejects.toThrow('disk full');
    expect(h.escalations.list()[0]).toMatchObject({ state: 'open', answer: null });
    broken = false;
    expect((await h.answer(binding)).success).toBe(true);
  });

  it('drops closed rows after 30 days and keeps live ones', async () => {
    const h = host();
    const closed = await h.publish('t1');
    h.escalations.retract(desktop.deviceId, closed, 'resolved');
    await h.clock.advanceTo(h.clock.now() + 29 * DAY);
    expect(h.escalations.list().map((e) => e.id)).toEqual([closed]);
    await h.clock.advanceTo(h.clock.now() + 2 * DAY);
    const open = await h.publish('t2');
    expect(h.escalations.list().map((e) => e.id)).toEqual([open]);
  });
});

describe('audit log', () => {
  it('only ever appends', async () => {
    const h = host();
    const id = await h.publish();
    await h.answer(h.bind(id));
    const [first] = h.auditLines();
    host(h.stateDir, h.clock).escalations.settle(desktop.deviceId, id, 'applied');
    expect(h.auditLines()).toEqual([first, expect.objectContaining({ type: 'settle' })]);
  });

  it('appends to the configured file, which the host creates, and to nothing else', () => {
    const stateDir = tempDir();
    const auditLogPath = join(tempDir(), 'audit.log');
    const config = { stateDir, auditLogPath };
    const create = () => createAudit({ clock: new ManualClock(0), config });

    expect(create).toThrow(/ENOENT/);
    expect(existsSync(auditLogPath)).toBe(false);

    writeFileSync(auditLogPath, 'earlier\n');
    const audit = create();
    const entry = {
      at: 1,
      type: 'send' as const,
      deviceId: null,
      requestId: null,
      bindingHash: null,
      detail: 'd',
    };
    audit.append(entry);
    expect(readFileSync(auditLogPath, 'utf8')).toBe(`earlier\n${JSON.stringify(entry)}\n`);
    expect(existsSync(join(stateDir, 'audit'))).toBe(false);

    rmSync(auditLogPath);
    expect(() => audit.append(entry)).toThrow(/ENOENT/);
    expect(existsSync(auditLogPath)).toBe(false);
  });
});

describe('digest lines', () => {
  it('survive a restart for 30 days', async () => {
    const clock = new ManualClock(1_000_000);
    const config = { stateDir: tempDir() };
    const open = () => {
      const deps = { clock, config, audit: { append: () => {} } };
      return createFleet({ ...deps, escalations: createEscalations({ ...deps, onDigest() {} }) });
    };
    open().addDigest({
      source: 'factory',
      kind: 'draft',
      subjectKey: 'job:1',
      count: 1,
      title: 't',
      summary: 's',
      quote: null,
      url: null,
      escalationId: null,
      eventId: null,
    });
    await clock.advanceTo(clock.now() + 29 * DAY);
    expect(open().digest(0)).toEqual([expect.objectContaining({ subjectKey: 'job:1' })]);
    await clock.advanceTo(clock.now() + 2 * DAY);
    expect(open().digest(0)).toEqual([]);
  });
});
