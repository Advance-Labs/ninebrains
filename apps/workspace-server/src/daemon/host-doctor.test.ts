import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createInMemoryFactoryRuntime } from '@emdash/core/runtimes/factory/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnose, printAuditLog, runDoctor } from './host-doctor';
import { hostPaths, systemHost, type Host } from './host-system';

const MIB = 1024 ** 2;
const VERSION = '1.0.0';
let root: string;
let host: Host;
let log: string[];
/** Answers by the start of the command line; the longest match wins. */
let answers: Record<string, string>;
let status: Awaited<ReturnType<Host['factoryStatus']>>;

const tailnet = (self: object = {}) =>
  JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: 'host.example.ts.net.', Tags: ['tag:nb-host'], ...self },
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nb-doctor-'));
  log = [];
  const paths = {
    ...hostPaths,
    versions: join(root, 'versions'),
    record: join(root, 'upgrade.json'),
    factoryEnv: join(root, 'factory.env'),
    factoryStateDir: root,
    backups: join(root, 'backups'),
    meminfo: join(root, 'meminfo'),
    systemSlice: join(root, 'system.slice'),
    rebootRequired: join(root, 'reboot-required'),
    tailscaledDefaults: join(root, 'tailscaled'),
  };
  answers = {
    'systemctl show': 'ActiveState=active\nConditionResult=yes\nNRestarts=0\n',
    'systemctl --user show': 'active\n',
    'systemctl show --property=MemoryMax user-1001.slice': `MemoryMax=${8192 * MIB}\n`,
    'systemctl show --property=MemoryMax ninebrains-factory': `MemoryMax=${512 * MIB}\n`,
    'systemctl show --property=MemoryMax ninebrains-triage': `MemoryMax=${768 * MIB}\n`,
    findmnt: 'nb-state\n',
    'id -u dev': '1001\n',
    'id -nG dev': 'dev\n',
    'tailscale status': tailnet(),
    'tailscale serve status': '{"TCP":{"443":{"HTTPS":true}}}',
    'tailscale debug prefs': '{"OperatorUser":""}',
    [join(paths.versions, 'current/bin/emdash-workspace-server')]:
      `workspace-server daemon running at x (version ${VERSION}, uptime 1ms)`,
  };
  const answer = async (command: string, args: string[]) => {
    const line = [command, ...args].join(' ');
    const key = Object.keys(answers)
      .filter((start) => line.startsWith(start))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`unexpected: ${line}`);
    return answers[key]!;
  };
  const runtime = createInMemoryFactoryRuntime();
  status = {
    version: VERSION,
    uptimeMs: 1,
    schemaVersion: 1,
    paused: false,
    heartbeat: { ...runtime.heartbeat.current(), deadMan: 'ok', lastDeadManAt: Date.now() },
    monitor: runtime.monitor.status(),
  };
  host = {
    paths,
    run: answer,
    as: (_user, command, args) => answer(command, args),
    self: () => Promise.reject(new Error('doctor changes nothing')),
    factoryStatus: async () => status,
    log: (line) => void log.push(line),
    healthTimeoutMs: 0,
    stableMs: 0,
    pollMs: 0,
  };

  await mkdir(join(paths.versions, VERSION), { recursive: true });
  await symlink(VERSION, join(paths.versions, 'current'));
  await writeFile(join(paths.versions, VERSION, 'versions.lock'), 'node 24 u h\nclaude 2 u h\n');
  await writeFile(
    paths.factoryEnv,
    'EMDASH_WS_GATEWAY_HOST=host.example.ts.net\nEMDASH_WS_RP_ID=host.example.ts.net\n'
  );
  await writeFile(paths.meminfo, `MemTotal: ${10_000 * 1024} kB\nSwapTotal: 4194300 kB\n`);
  await mkdir(paths.systemSlice);
  await writeFile(join(paths.systemSlice, 'memory.stat'), `anon ${200 * MIB}\n`);
  await mkdir(paths.backups);
  const now = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(join(paths.backups, `catalog-${now}.db`), '');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** What fails, apart from the disks of the machine running the test. */
const failures = async (deadlineMs?: number) =>
  (await diagnose(host, deadlineMs))
    .filter((f) => f.level === 'FAIL' && !f.check.endsWith('filesystem'))
    .map((f) => f.check);

describe('doctor', () => {
  it('reports a healthy host', async () => {
    expect(await failures()).toEqual([]);
    await runDoctor(host);
    const text = log.join('\n');
    expect(text).toContain('node 24, claude 2, installed 0 days ago');
    expect(text).toContain('the newest copy is 0 h old');
    expect(text).toMatch(/info {2}tailscale ephemeral: not shown to the node/);
  });

  it('warns when no catalog backup is there, or the folder is not', async () => {
    const backup = async () => (await diagnose(host)).find((f) => f.check === 'catalog.db backup');
    await rm(host.paths.backups, { recursive: true });
    expect(await backup()).toMatchObject({
      level: 'warn',
      detail: expect.stringMatching(/not there$/),
    });
    await mkdir(host.paths.backups);
    expect(await backup()).toMatchObject({
      level: 'warn',
      detail: expect.stringMatching(/^none in/),
    });
  });

  it('checks that the factory, triage and the system fit outside the dev slice', async () => {
    await writeFile(join(host.paths.systemSlice, 'memory.stat'), `anon ${600 * MIB}\n`);
    expect(await failures()).toEqual(['memory reserve']);

    answers['systemctl show --property=MemoryMax user-1001.slice'] = 'MemoryMax=infinity\n';
    expect(await failures()).toEqual(['memory reserve']);
  });

  it.each([
    ['another name than the RP ID', { DNSName: 'host-1.example.ts.net.' }, 'tailscale name'],
    ['no tag', { Tags: undefined }, 'tailscale tag'],
    ['a key that expires', { KeyExpiry: '2027-01-01T00:00:00Z' }, 'tailscale key expiry'],
  ])('fails on a Tailscale node with %s', async (_, self, check) => {
    answers['tailscale status'] = tailnet(self);
    expect(await failures()).toEqual([check]);
  });

  it('fails when dev could administer Tailscale', async () => {
    const check = ['dev cannot run tailscale cert, serve or set'];
    answers['tailscale debug prefs'] = '{"OperatorUser":"dev"}';
    expect(await failures()).toEqual(check);
    answers['tailscale debug prefs'] = '{}';
    await writeFile(host.paths.tailscaledDefaults, 'TS_PERMIT_CERT_UID=dev\n');
    expect(await failures()).toEqual(check);
  });

  it('fails on a dead-man, a source, triage or push that is broken', async () => {
    const { monitor, heartbeat } = status;
    status = {
      ...status,
      heartbeat: { ...heartbeat, deadMan: 'fail' },
      monitor: {
        ...monitor,
        slack: { ...monitor.slack, enabled: true, error: 'auth_expired' },
        triage: { ...monitor.triage, error: 'unavailable' },
        push: { ...monitor.push, consecutiveFailures: 3 },
      },
    };
    expect(await failures()).toEqual(['dead-man', 'slack', 'triage', 'push']);
  });

  it("does not let dev's version edit the report", async () => {
    answers[join(host.paths.versions, 'current/bin/emdash-workspace-server')] =
      'running at x (version 1\u001b[2A\u009b2K\u202e\nok    tailscale funnel: off, uptime 1ms)';
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      host.log = systemHost().log;
      expect(await runDoctor(host)).toBe(false);
      const lines = write.mock.calls
        .map(([text]) => String(text))
        .join('')
        .split('\n');
      expect(lines.filter((line) => line.startsWith('ok    tailscale funnel'))).toHaveLength(1);
      expect(lines).toContain(
        "FAIL  dev's workspace server answers: running at x " +
          '(version 1?[2A?2K? ok tailscale funnel: off, uptime 1ms)'
      );
    } finally {
      write.mockRestore();
    }
  });

  it('still reports the rest when the factory is down or an upgrade was cut short', async () => {
    host.factoryStatus = () => Promise.reject(new Error('connect ENOENT'));
    const at = { dir: VERSION, version: VERSION, sha256: '' };
    await writeFile(
      host.paths.record,
      JSON.stringify({ state: 'switching', from: at, to: at, copiedAt: '' })
    );
    expect(await failures()).toEqual(['factory answers', 'upgrade', 'factory']);
    expect(await runDoctor(host)).toBe(false);
  });

  it('still reports the rest when dev stalls what is asked as dev', async () => {
    host.as = () => new Promise(() => {});
    expect(await failures(1_000)).toEqual([
      'ninebrains-workspace-server.service (dev)',
      "dev's workspace server answers",
    ]);
  });

  it.each([
    [true, 'old ?[2J\u00e9\nnew ?\n'],
    [false, 'old \u001b[2J\u00e9\nnew \r\n'],
  ])('prints the audit log, made harmless for a terminal (%s)', async (isTTY, expected) => {
    host.paths.auditLog = join(root, 'audit/audit.log');
    await mkdir(join(root, 'audit'));
    await writeFile(`${host.paths.auditLog}.20260101T000000Z`, 'old \u001b[2J\u00e9\n');
    await writeFile(host.paths.auditLog, 'new \r\n');
    const chunks: Buffer[] = [];
    const out = new Writable({
      write: (chunk: Buffer, _, done) => {
        chunks.push(chunk);
        done();
      },
    });
    await printAuditLog(host, Object.assign(out, { isTTY }));
    expect(Buffer.concat(chunks).toString()).toBe(expected);
  });
});
