/** `doctor`: one line per check, `FAIL` where something has to be done. Changes nothing. */
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import { runWithTimeout } from '@emdash/shared/scheduling';
import type { FactoryStatus } from '../factory/probe';
import { DEV_UNIT, oneLine, printable, ROOT_UNITS, show, type Host } from './host-system';
import { installed, readUpgradeRecord, rollbackCommand } from './host-upgrade';

export type Level = 'ok' | 'info' | 'warn' | 'FAIL';
export type Finding = { level: Level; check: string; detail: string };

const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** For a whole check. */
const DEADLINE_MS = 30_000;
const TIMERS = ['ninebrains-tailnet-status.timer', 'ninebrains-audit-rotate.timer'];
/** O-04's file names. */
const BACKUP = /^catalog-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/;

type Check = (host: Host) => Promise<Finding[]>;
const DEV_SERVER = "dev's workspace server answers";
/** What asks `dev` is a check of its own: `dev` can stall it, and must not take others with it. */
const checks: Record<string, Check> = {
  units: checkUnits,
  [`${DEV_UNIT} (dev)`]: checkDevUnit,
  versions: checkVersions,
  [DEV_SERVER]: checkDevServer,
  disk: checkDisk,
  memory: checkMemory,
  'catalog backup': checkBackup,
  tailscale: checkTailscale,
  factory: checkFactory,
};

/** Prints every finding and returns whether none is a failure. */
export async function runDoctor(host: Host): Promise<boolean> {
  const findings = await diagnose(host);
  for (const { level, check, detail } of findings) {
    // One line each: some of this is what `dev` says, and it must not add a finding of its own.
    host.log(`${level.padEnd(4)}  ${check}: ${oneLine(detail)}`);
  }
  return findings.every((f) => f.level !== 'FAIL');
}

/** A check that cannot run, or does not end, is a failure of its own; the others still report. */
export async function diagnose(host: Host, deadlineMs = DEADLINE_MS): Promise<Finding[]> {
  const results = await Promise.all(
    Object.entries(checks).map(([name, check]) =>
      runWithTimeout(() => check(host), { timeoutMs: deadlineMs }).catch((error: unknown) => [
        finding('FAIL', name, error instanceof Error ? error.message : String(error)),
      ])
    )
  );
  return results.flat();
}

/**
 * As it is, unless it goes to a terminal: `nbfactory` can append any bytes, and an escape sequence
 * could hide the entries before it.
 */
export async function printAuditLog(
  host: Host,
  out: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout
): Promise<void> {
  const dir = dirname(host.paths.auditLog);
  // Rotated logs are `audit.log.<UTC time>`, so by name is by age; the live one is last.
  const old = (await readdir(dir)).filter((name) => name.startsWith('audit.log.')).sort();
  for (const path of [...old.map((name) => join(dir, name)), host.paths.auditLog]) {
    if (out.isTTY) {
      await pipeline(createReadStream(path, 'utf8'), harmless, out, { end: false });
    } else {
      await pipeline(createReadStream(path), out, { end: false });
    }
  }
}

async function* harmless(chunks: AsyncIterable<string>) {
  for await (const chunk of chunks) yield printable(chunk);
}

const finding = (level: Level, check: string, detail: string): Finding => ({
  level,
  check,
  detail,
});
const must = (good: boolean, check: string, detail: string) =>
  finding(good ? 'ok' : 'FAIL', check, detail);

async function checkUnits(host: Host): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const unit of [...ROOT_UNITS, 'tailscaled.service', ...TIMERS]) {
    const state = await show(host, unit, 'ActiveState', 'ConditionResult', 'NRestarts');
    const restarts = Number(state['NRestarts'] ?? 0);
    const detail = `${state['ActiveState']}${restarts > 0 ? `, ${restarts} restarts` : ''}`;
    const waiting = state['ActiveState'] === 'inactive' && state['ConditionResult'] === 'no';
    if (unit === 'ninebrains-triage.service' && waiting) {
      found.push(finding('warn', unit, 'off: its token has not been entered'));
    } else {
      found.push(must(state['ActiveState'] === 'active', unit, detail));
    }
  }
  return found;
}

async function checkDevUnit(host: Host): Promise<Finding[]> {
  const query = ['--user', 'show', '--property=ActiveState', '--value', DEV_UNIT];
  const state = (await host.as('dev', 'systemctl', query)).trim();
  return [must(state === 'active', `${DEV_UNIT} (dev)`, state)];
}

async function checkDevServer(host: Host): Promise<Finding[]> {
  const { version } = await installed(host);
  const launcher = join(host.paths.versions, 'current/bin/emdash-workspace-server');
  const text = await host.as('dev', launcher, ['status', '--socket', host.paths.devSocket]);
  const server = /\(version (.+), uptime/.exec(text)?.[1] ?? text.trim();
  return [must(server === version, DEV_SERVER, server)];
}

async function checkVersions(host: Host): Promise<Finding[]> {
  const { versions } = host.paths;
  const { dir, version, sha256 } = await installed(host);
  const found = [finding('info', 'version', `${dir}, server sha256 ${sha256}`)];

  const factory = await host.factoryStatus().then((s) => s.version, String);
  found.push(must(factory === version, 'factory answers', factory));

  const lock = join(versions, 'current/versions.lock');
  const written = await stat(lock).catch(() => undefined);
  if (written) {
    const days = Math.floor((Date.now() - written.mtimeMs) / DAY);
    const tools = (await readFile(lock, 'utf8'))
      .split('\n')
      .flatMap((line) => /^(node|claude|codex) (\S+)/.exec(line)?.slice(1, 3).join(' ') ?? []);
    const detail = `${tools.join(', ')}, installed ${days} days ago`;
    found.push(finding(days > 60 ? 'warn' : 'ok', 'tools', detail));
  } else {
    found.push(finding('warn', 'tools', 'no versions.lock in the current version'));
  }

  const record = await readUpgradeRecord(host);
  if (record?.state === 'switching') {
    const command = rollbackCommand(host, record);
    found.push(
      finding('FAIL', 'upgrade', `to ${record.to.dir} did not finish; run \`${command}\``)
    );
  } else if (record) {
    found.push(finding('info', 'rollback', `would go back to ${record.from.dir}`));
  }
  return found;
}

async function checkDisk(host: Host): Promise<Finding[]> {
  const free = async (path: string) => {
    const { bavail, bsize } = await statfs(path);
    return bavail * bsize;
  };
  const state = host.paths.factoryStateDir;
  const [root, factory, label] = await Promise.all([
    free('/'),
    free(state),
    host.run('findmnt', ['-n', '-o', 'LABEL', '--target', state]).catch(() => ''),
  ]);
  return [
    must(root >= 10 * GIB, 'root filesystem', `${gib(root)} free (at least 10 GB)`),
    must(factory >= GIB, 'state filesystem', `${gib(factory)} free (at least 1 GB)`),
    must(
      label.trim() === 'nb-state',
      'state disk',
      label.trim() === 'nb-state' ? 'mounted' : `${state} is not on the nb-state disk`
    ),
  ];
}

/** The factory, triage, tailscaled and the system must fit in what `dev`'s slice leaves (R5-25). */
async function checkMemory(host: Host): Promise<Finding[]> {
  const { meminfo, systemSlice } = host.paths;
  const text = await readFile(meminfo, 'utf8');
  const kib = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1]) * 1024;
  const total = kib('MemTotal');
  const swap = kib('SwapTotal');

  const uid = (await host.run('id', ['-u', 'dev'])).trim();
  const limit = async (unit: string) =>
    Number((await show(host, unit, 'MemoryMax'))['MemoryMax'] ?? NaN); // "infinity" is NaN too
  const dev = await limit(`user-${uid}.slice`);
  const caps = (await Promise.all(ROOT_UNITS.map(limit))).reduce((a, b) => a + b, 0);
  // Resident memory only: the page cache is given back when something needs it.
  const used = async (dir: string) => {
    const stats = await readFile(join(dir, 'memory.stat'), 'utf8').catch(() => '');
    return Number(/^anon (\d+)$/m.exec(stats)?.[1] ?? 0);
  };
  const own = await Promise.all(ROOT_UNITS.map((unit) => used(join(systemSlice, unit))));
  const system = Math.max(0, (await used(systemSlice)) - own.reduce((a, b) => a + b, 0));

  const reserve = total - dev;
  return [
    must(
      reserve >= caps + system,
      'memory reserve',
      Number.isNaN(reserve) || Number.isNaN(caps)
        ? "dev's slice, the factory or triage has no memory limit"
        : `${gib(reserve)} outside dev's slice; factory and triage may use ${gib(caps)}, ` +
            `the system uses ${gib(system)}`
    ),
    // The kernel keeps one page of the 4 GB file for its header.
    must(swap >= 4 * GIB - 1024 ** 2, 'swap', `${gib(swap)} (4 GB expected)`),
  ];
}

async function checkBackup(host: Host): Promise<Finding[]> {
  const check = 'catalog.db backup';
  const { backups } = host.paths;
  const names = await readdir(backups).catch(() => undefined);
  if (!names) return [finding('warn', check, `${backups} is not there`)];
  const taken = names.flatMap((name) => {
    const [, day, h, m, s, ms] = BACKUP.exec(name) ?? [];
    return day === undefined ? [] : [Date.parse(`${day}T${h}:${m}:${s}.${ms}Z`)];
  });
  if (taken.length === 0) return [finding('warn', check, `none in ${backups}`)];
  const hours = Math.floor((Date.now() - Math.max(...taken)) / HOUR);
  return [finding(hours > 48 ? 'warn' : 'ok', check, `the newest copy is ${hours} h old`)];
}

type TailscaleStatus = {
  BackendState?: string;
  Self?: { DNSName?: string; Tags?: string[]; KeyExpiry?: string; Expired?: boolean };
};
type ServeStatus = { TCP?: Record<string, unknown>; AllowFunnel?: Record<string, boolean> };

async function checkTailscale(host: Host): Promise<Finding[]> {
  const json = async <T>(...args: string[]) =>
    ((JSON.parse((await host.run('tailscale', args)) || '{}') as T | null) ?? {}) as T;
  const [status, serve, prefs, defaults, env, groups] = await Promise.all([
    json<TailscaleStatus>('status', '--json'),
    json<ServeStatus>('serve', 'status', '--json'),
    json<{ OperatorUser?: string }>('debug', 'prefs'),
    readFile(host.paths.tailscaledDefaults, 'utf8').catch(() => ''),
    readFile(host.paths.factoryEnv, 'utf8').then(parseEnv),
    host.run('id', ['-nG', 'dev']),
  ]);
  const self = status.Self ?? {};
  const name = (self.DNSName ?? '').replace(/\.$/, '');
  const gateway = env['EMDASH_WS_GATEWAY_HOST'];
  const rpId = env['EMDASH_WS_RP_ID'];
  const ports = Object.keys(serve.TCP ?? {});
  const funnel = Object.values(serve.AllowFunnel ?? {}).some(Boolean);
  const permitted = [
    prefs.OperatorUser && `operator is ${prefs.OperatorUser}`,
    /^\s*(?:export\s+)?TS_PERMIT_CERT_UID=/m.test(defaults) && 'TS_PERMIT_CERT_UID is set',
    /\b(sudo|admin|root)\b/.test(groups) && `dev is in ${groups.trim()}`,
  ].filter(Boolean);

  return [
    must(status.BackendState === 'Running', 'tailscale', status.BackendState ?? 'no answer'),
    must(
      name !== '' && name === gateway && name === rpId,
      'tailscale name',
      `node ${name || '(none)'}, gateway host ${gateway}, RP ID ${rpId}`
    ),
    must(
      self.Tags?.includes('tag:nb-host') === true,
      'tailscale tag',
      self.Tags?.join(', ') ?? 'the node has no tag'
    ),
    // Left out of the status when expiry is off, as it is for a tagged node.
    must(
      !self.Expired && self.KeyExpiry === undefined,
      'tailscale key expiry',
      self.KeyExpiry === undefined ? 'off' : `${self.KeyExpiry}; turn it off`
    ),
    finding('info', 'tailscale ephemeral', 'not shown to the node; check it in the admin console'),
    must(ports.length > 0, 'tailscale serve', ports.length > 0 ? ports.join(', ') : 'no mapping'),
    must(!funnel, 'tailscale funnel', funnel ? 'the host is open to the internet' : 'off'),
    must(
      permitted.length === 0,
      'dev cannot run tailscale cert, serve or set',
      permitted.join('; ') || 'no operator, no certificate user, no sudo'
    ),
  ];
}

async function checkFactory(host: Host): Promise<Finding[]> {
  const { monitor, heartbeat, schemaVersion } = await host.factoryStatus();
  const { triage, push } = monitor;
  const reboot = await stat(host.paths.rebootRequired).catch(() => undefined);
  return [
    finding('info', 'factory.db', `schema ${schemaVersion}`),
    finding(heartbeat.paused ? 'warn' : 'ok', 'factory', heartbeat.paused ? 'paused' : 'running'),
    finding(
      heartbeat.deadMan === 'ok' ? 'ok' : heartbeat.deadMan === 'unset' ? 'warn' : 'FAIL',
      'dead-man',
      `${heartbeat.deadMan}, last ping ${ago(heartbeat.lastDeadManAt)}`
    ),
    ...(['github', 'linear', 'slack'] as const).map((name) => source(name, monitor[name])),
    must(
      triage.error === null,
      'triage',
      `${triage.error ?? 'no error'}, last answer ${ago(triage.lastOkAt)}, ` +
        `${triage.runsThisHour} runs this hour, $${triage.usdToday.toFixed(2)} today` +
        (triage.capped ? ', at its cap' : '')
    ),
    must(
      push.consecutiveFailures === 0,
      'push',
      `${push.activeSubscriptions} subscriptions, last sent ${ago(push.lastPushOkAt)}, ` +
        `${push.consecutiveFailures} failures in a row, ${push.pushesToday} today`
    ),
    finding(
      reboot ? 'warn' : 'ok',
      'reboot',
      reboot ? `needed since ${ago(reboot.mtimeMs)}` : 'not needed'
    ),
  ];
}

function source(name: string, state: FactoryStatus['monitor']['github']): Finding {
  if (!state.enabled) return finding('info', name, 'off');
  const detail = `${state.error ?? 'no error'}, last good poll ${ago(state.lastOkAt)}`;
  return must(state.error === null, name, state.paused ? `paused, ${detail}` : detail);
}

function ago(at: number | null): string {
  if (at === null) return 'never';
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  return minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;
