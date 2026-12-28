/**
 * `upgrade` and `rollback` on the host image (O-06). A version is a root-owned directory under
 * `/opt/ninebrains/versions`; `current` picks the one every unit runs. Nothing is switched until the
 * new version has passed its checks, and any failure after that goes back by itself.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access,
  appendFile,
  constants,
  cp,
  mkdir,
  open,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { assertNoTools } from './claude-probe';
import type { CopySlot } from './host-databases';
import { DEV_UNIT, devDatabases, oneLine, ROOT_UNITS, show, type Host } from './host-system';
import { withFileLock } from './lock';

export const DEFAULT_RELEASES_URL =
  'https://github.com/Advance-Labs/ninebrains/releases/download/workspace-server';

/** What `upgrade --tools` replaces; the lock's apt keys only matter to `build.sh`. */
const TOOLS = ['node', 'claude', 'codex'] as const;
type Tool = (typeof TOOLS)[number];
/** A tools upgrade keeps the server version, so its directory needs a name of its own. */
const TOOLS_SUFFIX = /-tools\.[0-9a-f]{12}$/;

/** One installed version: its directory under `versions`, and the server artifact in it. */
type Installed = { dir: string; version: string; sha256: string };
export type UpgradeRecord = {
  state: 'switching' | 'done';
  from: Installed;
  to: Installed;
  /** When the databases were last copied: writes after it can be lost by a rollback. */
  copiedAt: string;
  /** Where those copies are. */
  copies: CopySlot;
  /** What a rollback that did not finish has done: its retry must not stop the factory again. */
  undone?: { factory: boolean; restored: string[] };
};
export type RollbackResult = { version: string; restored: string[]; since: string; until: string };

type Next = Installed & {
  /** Fills the empty, root-only `staging`. */
  install(staging: string): Promise<void>;
  /** Tries it there, once others can read it and before anything uses it. */
  check(dir: string): Promise<void>;
};

export async function upgradeServer(
  host: Host,
  options: { version: string; sha256: string; baseUrl?: string }
): Promise<void> {
  const { version, sha256, baseUrl = DEFAULT_RELEASES_URL } = options;
  await exclusively(host, async () => {
    const from = await installed(host);
    if (version === from.version) throw new Error(`${version} is already the current version`);
    const current = join(host.paths.versions, from.dir);
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    await switchTo(host, from, {
      dir: version,
      version,
      sha256,
      async install(staging) {
        const archive = join(staging, 'server.tar.gz');
        const name = `emdash-workspace-server-${version}-linux-${arch}.tar.gz`;
        await fetchPinned(host, `${baseUrl}/${version}/${name}`, sha256, archive);
        await untar(host, archive, staging);
        // The tools and their lock move only with `--tools`.
        await cp(join(current, 'tools'), join(staging, 'tools'), copyOptions);
        await copyIfPresent(join(current, 'versions.lock'), join(staging, 'versions.lock'));
        // Releases carry the phone app; an image can have been built with its own.
        if (!(await present(join(staging, 'mobile')))) {
          await copyIfPresent(join(current, 'mobile'), join(staging, 'mobile'));
        }
      },
      check: (dir) => checkServer(host, dir, version),
    });
  });
}

export async function upgradeTools(host: Host, lockFile: string): Promise<void> {
  const text = await readFile(lockFile, 'utf8');
  const lock = parseVersionsLock(text);
  await exclusively(host, async () => {
    const from = await installed(host);
    const current = join(host.paths.versions, from.dir);
    const id = createHash('sha256').update(text).digest('hex').slice(0, 12);
    const dir = `${from.version}-tools.${id}`;
    if (dir === from.dir) throw new Error('these tools are already the current ones');
    await switchTo(host, from, {
      ...from,
      dir,
      async install(staging) {
        const old = join(current, 'tools');
        await cp(current, staging, { ...copyOptions, filter: (source) => source !== old });
        await installTools(host, lock, staging);
        await writeFile(join(staging, 'versions.lock'), text);
      },
      async check(target) {
        const bin = join(target, 'tools');
        await host.as('nbtriage', join(bin, 'node/bin/node'), ['--version']);
        await host.as('nbtriage', join(bin, 'bin/codex'), ['--version']);
        await assertNoTools(host, join(bin, 'bin/claude'));
        await checkServer(host, target, from.version);
      },
    });
  });
}

/** Goes back to the version before the last upgrade, or out of one that was cut short. */
export async function rollback(host: Host): Promise<RollbackResult> {
  return exclusively(host, async () => {
    const record = await readUpgradeRecord(host);
    if (!record) throw new Error('there is no upgrade to roll back');
    return goBack(host, record, 'on demand');
  });
}

export async function readUpgradeRecord(host: Host): Promise<UpgradeRecord | undefined> {
  const text = await readFile(host.paths.record, 'utf8').catch(ignoreMissing);
  return text === undefined ? undefined : (JSON.parse(text) as UpgradeRecord);
}

/** With the old version's own binary: `current` can be the one that does not work. */
export const rollbackCommand = (host: Host, { from }: UpgradeRecord) =>
  `sudo ${join(host.paths.versions, from.dir, 'bin/emdash-workspace-server')} rollback`;

export async function installed(host: Host): Promise<Installed> {
  const link = await readlink(join(host.paths.versions, 'current')).catch(ignoreMissing);
  if (link === undefined) throw new Error('this machine was not set up from the host image');
  const dir = basename(link);
  const env = parseEnv(await readFile(host.paths.factoryEnv, 'utf8'));
  return {
    dir,
    version: dir.replace(TOOLS_SUFFIX, ''),
    sha256: env['EMDASH_WS_PINNED_SERVER_SHA256'] ?? '',
  };
}

export function parseVersionsLock(text: string): Record<Tool, { url: string; sha256: string }> {
  const found: Partial<Record<Tool, { url: string; sha256: string }>> = {};
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [name, , url, sha256, ...rest] = line.trim().split(/\s+/);
    if (!url || !/^[0-9a-f]{64}$/.test(sha256 ?? '') || rest.length > 0) {
      throw new Error(`versions.lock: cannot read the line for '${name}'`);
    }
    const tool = TOOLS.find((t) => t === name);
    if (tool) found[tool] = { url, sha256: sha256! };
  }
  const { node, claude, codex } = found;
  if (!node || !claude || !codex) throw new Error(`versions.lock must pin ${TOOLS.join(', ')}`);
  return { node, claude, codex };
}

async function switchTo(host: Host, from: Installed, next: Next): Promise<void> {
  const { versions } = host.paths;
  const last = await readUpgradeRecord(host);
  if (last?.state === 'switching') {
    throw new Error(
      `the last upgrade did not finish; run \`${rollbackCommand(host, last)}\` first`
    );
  }
  // Until the switch, the last upgrade can still be rolled back: leave its copies alone.
  const copies: CopySlot = last?.copies === '1' ? '2' : '1';
  // Before anything else, so a database that cannot be copied stops here.
  await copyFactory(host, copies);
  await copyDev(host, copies);

  const target = join(versions, next.dir);
  const staging = join(versions, '.staging');
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });
  try {
    host.log(`installing ${next.dir}`);
    await next.install(staging);
    await access(join(staging, 'bin/emdash-workspace-server'), constants.X_OK);
    // Everything the units execute is root's to write and everyone's to read.
    await host.run('chmod', ['-R', 'u=rwX,go=rX', staging]);
    host.log(`checking ${next.dir}`);
    await next.check(staging);
    // `dev` can break its own service manager. Find out while everything still runs.
    await devSystemctl(host, 'show', '--property=ActiveState', '--value');
    // Only now: the directory can be the one the last record goes back to.
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw new Error(`nothing was switched: ${message(error)}`, { cause: error });
  }

  const { dir, version, sha256 } = next;
  const record: UpgradeRecord = {
    state: 'switching',
    from,
    to: { dir, version, sha256 },
    copiedAt: new Date().toISOString(),
    copies,
  };
  await writeRecord(host, record);
  try {
    host.log(`switching ${from.dir} -> ${dir}`);
    // Again with the servers stopped: a rollback then loses only what the new version wrote.
    // `dev` first, so nothing it can break or delay finds the factory stopped.
    record.copiedAt = new Date().toISOString();
    await devSystemctl(host, 'stop');
    await copyDev(host, copies);
    await rootSystemctl(host, 'stop');
    await copyFactory(host, copies);
    await writeRecord(host, record);
    await point(host, record.to);
    await rootSystemctl(host, 'start');
    // Before `dev`'s side, which `dev` can delay: a broken factory has to go back at once.
    await waitHealthy(host, () => factoryHealthy(host, version));
    await waitHealthy(host, triageHealthy(host));
    await linkForDev(host, record.to);
    await devSystemctl(host, 'start');
    await waitHealthy(host, () => devHealthy(host, version));
    // Again: it can have died since.
    await waitHealthy(host, () => factoryHealthy(host, version));
  } catch (error) {
    const reason = message(error);
    host.log(`upgrade failed: ${reason}\nrolling back to ${from.dir}`);
    const result = await goBack(host, record, reason);
    await rm(target, { recursive: true, force: true });
    throw new Error(
      `upgrade to ${dir} failed and was rolled back: ${reason}\n${describe(result)}`,
      {
        cause: error,
      }
    );
  }
  await writeRecord(host, { ...record, state: 'done' });
  await audit(host, 'upgrade', `${from.dir} -> ${dir} (server sha256 ${sha256})`);
}

/**
 * The factory first and on its own: `dev` runs agents, so nothing it can break may keep the factory
 * down. What fails for `dev` is reported, and running the rollback again retries only that.
 */
async function goBack(host: Host, record: UpgradeRecord, why: string): Promise<RollbackResult> {
  const { from, to, copies } = record;
  const undone = { factory: false, restored: [] as string[], ...record.undone };
  // Also marks it as unfinished, so a second run never takes the record for a finished upgrade.
  const save = () => writeRecord(host, { ...record, state: 'switching', undone });
  const restore = async (user: 'dev' | 'nbfactory', databases: string[]) => {
    const answer = await host.self(user, ['upgrade', 'restore-db', copies, ...databases]);
    const names = answer.split('\n');
    undone.restored.push(...databases.map((p) => basename(p)).filter((n) => names.includes(n)));
    await save();
  };
  const result = (): RollbackResult => ({
    version: from.dir,
    restored: undone.restored,
    since: record.copiedAt,
    until: new Date().toISOString(),
  });
  const failures: string[] = [];
  const attempt = (side: string, work: () => Promise<void>) =>
    work().catch((error: unknown) => void failures.push(`${side}: ${message(error)}`));

  let pointed = undone.factory;
  if (!undone.factory) {
    await attempt('factory', async () => {
      await save();
      await rootSystemctl(host, 'stop');
      await restore('nbfactory', [factoryDatabase(host)]);
      await host.self('nbfactory', ['upgrade', 'expire-escalations', host.paths.factoryStateDir]);
      await point(host, from);
      pointed = true;
      await rootSystemctl(host, 'start');
      await waitHealthy(host, () => factoryHealthy(host, from.version));
      // Going back again would not help, and an unfinished rollback blocks the upgrade that might.
      await waitHealthy(host, triageHealthy(host)).catch((error: unknown) =>
        host.log(`warning: ${message(error)}; see \`doctor\``)
      );
      undone.factory = true;
      await save();
    });
  }
  // Not before `current` has moved: `dev` would start the version it has to leave.
  if (pointed) {
    await attempt('dev', async () => {
      await linkForDev(host, from);
      await devSystemctl(host, 'stop');
      await restore('dev', devDatabases(host.paths));
      await devSystemctl(host, 'start');
      await waitHealthy(host, () => devHealthy(host, from.version));
    });
  }
  if (failures.length > 0) {
    throw new Error(
      [
        `rollback to ${from.dir} failed: ${failures.join('\n')}`,
        ...(undone.factory
          ? [`the factory and triage are back on ${from.dir}; ${lost(result())}`]
          : []),
        `to try again: ${rollbackCommand(host, record)}`,
      ].join('\n')
    );
  }
  await rm(host.paths.record, { force: true });
  await audit(host, 'rollback', `${to.dir} -> ${from.dir} (${why})`);
  return result();
}

export const describe = (result: RollbackResult): string =>
  `back on ${result.version}; ${lost(result)}; open escalations were expired`;

const lost = ({ restored, since, until }: RollbackResult) =>
  restored.length === 0
    ? 'no schema had moved, so no database was replaced and nothing was lost'
    : `restored ${restored.join(', ')}: what they stored between ${since} and their restore ` +
      `(${until} at the latest) is lost`;

const factoryDatabase = (host: Host) => join(host.paths.factoryStateDir, 'factory.db');

const copyFactory = (host: Host, slot: CopySlot) =>
  host.self('nbfactory', ['upgrade', 'copy-db', slot, factoryDatabase(host)]);
const copyDev = (host: Host, slot: CopySlot) =>
  host.self('dev', ['upgrade', 'copy-db', slot, ...devDatabases(host.paths)]);

// Triage without its token is skipped by its condition, which systemctl counts as success.
const rootSystemctl = (host: Host, verb: 'start' | 'stop') =>
  host.run('systemctl', [verb, ...ROOT_UNITS]);
const devSystemctl = (host: Host, verb: 'start' | 'stop' | 'show', ...options: string[]) =>
  host.as('dev', 'systemctl', ['--user', verb, ...options, DEV_UNIT]);

/**
 * Makes `next` what the units run and what the factory calls pinned. Runs while the factory is down,
 * so nothing in here may run as `dev`, who could keep it from ending.
 */
async function point(host: Host, next: Installed): Promise<void> {
  const { versions, factoryEnv } = host.paths;
  const link = join(versions, '.current');
  await rm(link, { force: true });
  await symlink(next.dir, link);
  await rename(link, join(versions, 'current'));

  const values: Record<string, string | undefined> = {
    EMDASH_WS_PINNED_SERVER_VERSION: next.version,
    EMDASH_WS_PINNED_SERVER_SHA256: next.sha256,
    EMDASH_WS_MOBILE_DIST_DIR: (await present(join(versions, next.dir, 'mobile')))
      ? join(versions, 'current/mobile')
      : undefined,
  };
  const kept = (await readFile(factoryEnv, 'utf8'))
    .split('\n')
    .filter((line) => line !== '' && !((line.split('=')[0] ?? '') in values));
  const set = Object.entries(values).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${v}`]));
  const { mode } = await stat(factoryEnv);
  await replaceFile(factoryEnv, `${[...kept, ...set].join('\n')}\n`, mode & 0o777);
}

/** `dev`'s own links, only for the desktop's version check: the unit does not use them. */
async function linkForDev(host: Host, next: Installed): Promise<void> {
  const { versions, devSocket } = host.paths;
  const root = dirname(dirname(devSocket));
  try {
    const ours = join(root, 'versions', next.version);
    await host.as('dev', 'ln', ['-sfnT', join(versions, next.dir), ours]);
    await host.as('dev', 'ln', ['-sfnT', `versions/${next.version}`, join(root, 'current')]);
  } catch (error) {
    host.log(`warning: could not update the links in ${root}: ${message(error)}`);
  }
}

async function waitHealthy(host: Host, check: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + host.healthTimeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`not healthy after the switch: ${message(error)}`, { cause: error });
      }
      await sleep(host.pollMs);
    }
  }
}

/**
 * One answer is not enough: the status socket opens before the gateway does, so a factory that
 * crash-loops can still answer.
 */
async function factoryHealthy(host: Host, version: string): Promise<void> {
  const factory = await host.factoryStatus();
  if (factory.version !== version) throw new Error(`the factory runs ${factory.version}`);
  if (factory.uptimeMs < host.stableMs) {
    throw new Error(`the factory does not stay up: it started ${factory.uptimeMs} ms ago`);
  }
}

/**
 * systemd calls triage "active" from the moment it is spawned, and again at every restart, so one
 * look proves nothing: the same process has to stay up. Its restart count is only reported, because
 * the count of an earlier crash loop can outlive a stop and start.
 */
function triageHealthy(host: Host): () => Promise<void> {
  let process: string | undefined;
  let since = 0;
  return async () => {
    const state = await show(
      host,
      'ninebrains-triage.service',
      'ActiveState',
      'ConditionResult',
      'NRestarts',
      'ExecMainStartTimestampMonotonic'
    );
    const active = state['ActiveState'];
    // Skipped by its condition: its token has not been entered.
    if (active === 'inactive' && state['ConditionResult'] === 'no') return;
    const seen = active === 'active' ? state['ExecMainStartTimestampMonotonic'] : undefined;
    if (seen === undefined || seen !== process) since = Date.now();
    process = seen;
    if (seen !== undefined && Date.now() - since >= host.stableMs) return;
    throw new Error(`triage does not stay up: ${active}, ${state['NRestarts']} restarts`);
  };
}

async function devHealthy(host: Host, version: string): Promise<void> {
  const launcher = join(host.paths.versions, 'current/bin/emdash-workspace-server');
  const status = await host.as('dev', launcher, ['status', '--socket', host.paths.devSocket]);
  if (!status.includes(`(version ${version},`)) throw new Error(`dev's ${status.trim()}`);
}

async function checkServer(host: Host, dir: string, version: string): Promise<void> {
  const launcher = join(dir, 'bin/emdash-workspace-server');
  const answer = await host.as('nbfactory', launcher, ['factory', '--check']);
  const found = (JSON.parse(answer) as { version?: unknown }).version;
  if (found !== version) throw new Error(`the artifact says it is ${String(found)}`);
}

async function installTools(
  host: Host,
  lock: ReturnType<typeof parseVersionsLock>,
  staging: string
): Promise<void> {
  const node = join(staging, 'tools/node');
  const bin = join(staging, 'tools/bin');
  await mkdir(node, { recursive: true });
  await mkdir(bin);
  const archive = join(staging, 'download');
  await fetchPinned(host, lock.node.url, lock.node.sha256, archive);
  await untar(host, archive, node);

  await fetchPinned(host, lock.claude.url, lock.claude.sha256, join(bin, 'claude'));

  await fetchPinned(host, lock.codex.url, lock.codex.sha256, archive);
  const member = basename(new URL(lock.codex.url).pathname, '.tar.gz');
  await host.run('tar', ['-xf', archive, '-C', bin, '--no-same-owner', member]);
  await rename(join(bin, member), join(bin, 'codex'));
  await rm(archive);
  await host.run('chmod', ['0755', join(bin, 'claude'), join(bin, 'codex')]);
}

async function untar(host: Host, archive: string, into: string): Promise<void> {
  await host.run('tar', ['-xf', archive, '-C', into, '--strip-components=1', '--no-same-owner']);
  await rm(archive, { force: true });
}

/** One trust path (R5-10): the hash given by the admin, never one published next to the file. */
async function fetchPinned(host: Host, url: string, sha256: string, to: string): Promise<void> {
  const only = ['--proto', '=https,file', '--proto-redir', '=https'];
  await host.run('curl', ['-fsSL', ...only, '-o', to, '--', url]);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(to)) hash.update(chunk as Buffer);
  const found = hash.digest('hex');
  if (found !== sha256) throw new Error(`SHA-256 mismatch for ${url}: got ${found}`);
}

/** Never creates the log: root made it `chattr +a`, and a missing one is `doctor`'s to report. */
async function audit(host: Host, type: 'upgrade' | 'rollback', detail: string): Promise<void> {
  const entry = {
    at: Date.now(),
    type,
    deviceId: null,
    requestId: null,
    bindingHash: null,
    detail,
  };
  try {
    const log = await open(host.paths.auditLog, constants.O_WRONLY | constants.O_APPEND);
    try {
      await appendFile(log, `${JSON.stringify(entry)}\n`);
    } finally {
      await log.close();
    }
  } catch (error) {
    host.log(`warning: not written to the audit log: ${message(error)}`);
  }
}

/** One upgrade or rollback at a time. A lock left by a killed one is taken over. */
async function exclusively<T>(host: Host, work: () => Promise<T>): Promise<T> {
  const { lock } = host.paths;
  const pid = Number(await readFile(lock, 'utf8').catch(ignoreMissing));
  if (pid > 0 && !isRunning(pid)) await rm(lock, { force: true });
  return withFileLock(lock, work, { timeoutMs: 0 });
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const writeRecord = (host: Host, record: UpgradeRecord) =>
  replaceFile(host.paths.record, `${JSON.stringify(record, null, 2)}\n`, 0o600);

async function replaceFile(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.new`;
  await rm(temporary, { force: true });
  const file = await open(temporary, 'wx', mode);
  try {
    await file.writeFile(text);
    await file.chmod(mode); // whatever the umask was
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}

const copyOptions = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true };

async function copyIfPresent(from: string, to: string): Promise<void> {
  if (await present(from)) await cp(from, to, copyOptions);
}

const present = async (path: string) => (await stat(path).catch(ignoreMissing)) !== undefined;

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

/** One line: an error can carry what `dev` said, and is printed next to commands for root. */
const message = (error: unknown) => oneLine(error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
