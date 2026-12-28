import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copyDatabases,
  EXPIRE_ESCALATIONS_MARKER,
  requestEscalationExpiry,
  restoreDatabases,
} from './host-databases';
import { devDatabases, hostPaths, type Host, type HostPaths } from './host-system';
import { parseVersionsLock, rollback, upgradeServer, upgradeTools } from './host-upgrade';

const exec = promisify(execFile);
const OLD = '1.0.0';
const NEW = '1.1.0';
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';

let root: string;
let paths: HostPaths;
let host: Host;
/** `user: command` for everything run as somebody. */
let calls: string[];
/** Versions that never answer health, and versions whose start moves the schemas. */
let broken: Set<string>;
let migrates: Set<string>;
let onDevStop: () => void;
/** The `dev` command that fails, by the start of its line in `calls`. */
let devFails: string | undefined;
let devSays: string;
/** How long the factory says it has been up. */
let uptimeMs: () => Promise<number>;
/** What systemd says about triage, on each version. */
let triage: () => string;
let logged: string[];

const unit = (state: string, startedAt: number, restarts = 0, condition = 'yes') =>
  `ActiveState=${state}\nConditionResult=${condition}\nNRestarts=${restarts}\n` +
  `ExecMainStartTimestampMonotonic=${startedAt}\n`;

const factoryDb = () => join(paths.factoryStateDir, 'factory.db');
const catalogDb = () => devDatabases(paths)[0]!;
const version = async () =>
  (await readlink(join(paths.versions, 'current'))).replace(/-tools\..*$/, '');

function sql(path: string, statement: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(statement).all();
  } finally {
    db.close();
  }
}

const launcher = (v: string) => `#!/bin/sh
case "$1" in
  factory) [ "$2" = --check ] && echo '{"version":"${v}"}' ;;
  status) echo "workspace-server daemon running at $3 (version ${v}, uptime 1ms)" ;;
esac
`;

const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');

/** Puts a release in the mirror and returns its hash. */
async function release(v: string, contents = launcher(v)): Promise<string> {
  const dir = join(root, 'mirror', v);
  const top = join(root, 'artifact', 'server');
  await rm(top, { recursive: true, force: true });
  await mkdir(join(top, 'bin'), { recursive: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(top, 'bin/emdash-workspace-server'), contents, { mode: 0o755 });
  const archive = join(dir, `emdash-workspace-server-${v}-linux-${arch}.tar.gz`);
  await exec('tar', ['-czf', archive, '-C', dirname(top), 'server']);
  return sha(archive);
}

const upgrade = (v: string, sha256: string) =>
  upgradeServer(host, { version: v, sha256, baseUrl: `file://${root}/mirror` });

/** What a real server does when it starts: migrate its databases, then write to them. */
async function startServers(): Promise<void> {
  if (!migrates.has(await version())) return;
  const [schema] = sql(factoryDb(), "SELECT value FROM meta WHERE key = 'schema_version'");
  if (schema?.['value'] === '2') return;
  sql(factoryDb(), "UPDATE meta SET value = '2' WHERE key = 'schema_version'");
  sql(factoryDb(), "INSERT INTO notes VALUES ('written after')");
  sql(catalogDb(), 'ALTER TABLE projects ADD COLUMN extra TEXT');
  sql(catalogDb(), "INSERT INTO projects (name) VALUES ('written after')");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nb-upgrade-'));
  calls = [];
  broken = new Set();
  migrates = new Set();
  onDevStop = () => {};
  devFails = undefined;
  devSays = 'dev is broken';
  uptimeMs = async () => 60_000;
  triage = () => unit('active', 1);
  logged = [];
  const at = (path: string) => join(root, path);
  paths = {
    ...hostPaths,
    versions: at('opt/versions'),
    record: at('opt/upgrade.json'),
    lock: at('run/upgrade.lock'),
    factoryEnv: at('etc/factory.env'),
    factoryStateDir: at('factory/state'),
    factorySocket: at('run/status.sock'),
    auditLog: at('audit/audit.log'),
    devSocket: at('dev/run/workspace.sock'),
  };
  host = {
    paths,
    async run(command, args) {
      if (command !== 'systemctl') return (await exec(command, args)).stdout;
      calls.push(`root: systemctl ${args.join(' ')}`);
      if (args[0] === 'start') await startServers();
      return args[0] === 'show' ? triage() : '';
    },
    async as(user, command, args) {
      const call = `${user}: ${basename(command)} ${args.join(' ')}`;
      calls.push(call);
      if (devFails && call.startsWith(devFails)) throw new Error(devSays);
      if (command === 'systemctl' && args[1] === 'stop') onDevStop();
      if (command === 'systemctl' || command === 'ln') return '';
      return (await exec(command, args)).stdout;
    },
    async self(user, [, step, ...rest]) {
      const call = `${user}: ${step} ${rest.map((path) => basename(path)).join(' ')}`;
      calls.push(call);
      if (devFails && call.startsWith(devFails)) throw new Error(devSays);
      const [slot, ...databases] = rest;
      if (step === 'copy-db') await copyDatabases(slot!, databases);
      if (step === 'expire-escalations') await requestEscalationExpiry(rest[0]!);
      return step === 'restore-db' ? (await restoreDatabases(slot!, databases)).join('\n') : '';
    },
    async factoryStatus() {
      if (broken.has(await version())) throw new Error('connect ECONNREFUSED');
      return { version: await version(), uptimeMs: await uptimeMs() } as never;
    },
    log: (line) => void logged.push(line),
    healthTimeoutMs: 60,
    stableMs: 15,
    pollMs: 5,
  };

  const old = join(paths.versions, OLD);
  await mkdir(join(old, 'bin'), { recursive: true });
  await mkdir(join(old, 'tools/bin'), { recursive: true });
  await writeFile(join(old, 'bin/emdash-workspace-server'), launcher(OLD), { mode: 0o755 });
  await writeFile(join(old, 'tools/bin/claude'), 'old claude');
  await writeFile(join(old, 'versions.lock'), 'old lock');
  await symlink(OLD, join(paths.versions, 'current'));
  for (const file of [paths.lock, paths.factoryEnv, paths.auditLog, factoryDb(), catalogDb()]) {
    await mkdir(dirname(file), { recursive: true });
  }
  await writeFile(paths.auditLog, '');
  await writeFile(
    paths.factoryEnv,
    `EMDASH_WS_FACTORY_ENABLED=true\nEMDASH_WS_PINNED_SERVER_VERSION=${OLD}\n` +
      `EMDASH_WS_PINNED_SERVER_SHA256=${'0'.repeat(64)}\nEMDASH_WS_RP_ID=host.test\n`
  );
  sql(factoryDb(), 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql(factoryDb(), "INSERT INTO meta VALUES ('schema_version', '1')");
  sql(factoryDb(), 'CREATE TABLE notes (text TEXT)');
  sql(catalogDb(), 'PRAGMA journal_mode = WAL');
  sql(catalogDb(), 'CREATE TABLE projects (name TEXT)');
  sql(catalogDb(), "INSERT INTO projects VALUES ('before')");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const auditTypes = async () =>
  (await readFile(paths.auditLog, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { type: string }).type);

/** Nothing of a refused upgrade may stay behind, and nothing may have been restarted. */
async function expectUntouched(): Promise<void> {
  expect(await readlink(join(paths.versions, 'current'))).toBe(OLD);
  expect((await readdir(paths.versions)).sort()).toEqual([OLD, 'current']);
  expect(calls.filter((call) => /systemctl (--user )?(stop|start)/.test(call))).toEqual([]);
  await expect(stat(paths.record)).rejects.toThrow(/ENOENT/);
}

describe('upgrade', () => {
  it('moves both sides to the pinned artifact, and rollback moves them back (F21)', async () => {
    migrates.add(NEW);
    const hash = await release(NEW);
    await upgrade(NEW, hash);

    expect(await version()).toBe(NEW);
    expect(await readFile(join(paths.versions, 'current/tools/bin/claude'), 'utf8')).toBe(
      'old claude'
    );
    const env = await readFile(paths.factoryEnv, 'utf8');
    expect(env).toContain(`EMDASH_WS_PINNED_SERVER_VERSION=${NEW}\n`);
    expect(env).toContain(`EMDASH_WS_PINNED_SERVER_SHA256=${hash}\n`);
    expect(env).toContain('EMDASH_WS_RP_ID=host.test\n');
    expect(env.match(/PINNED_SERVER_VERSION/g)).toHaveLength(1);
    // Copied and checked before anything stops.
    const stop = calls.findIndex((call) => call.includes(' stop '));
    expect(calls.slice(0, stop)).toEqual([
      'nbfactory: copy-db 1 factory.db',
      `dev: copy-db 1 ${devDatabases(paths)
        .map((path) => basename(path))
        .join(' ')}`,
      'nbfactory: emdash-workspace-server factory --check',
      'dev: systemctl --user show --property=ActiveState --value ninebrains-workspace-server.service',
    ]);
    expect(calls).toContain('dev: systemctl --user stop ninebrains-workspace-server.service');
    expect(calls).toContain('dev: systemctl --user start ninebrains-workspace-server.service');

    const result = await rollback(host);
    expect(result.restored).toEqual(['factory.db', 'catalog.db']);
    expect(await version()).toBe(OLD);
    expect(sql(factoryDb(), 'SELECT value FROM meta')).toEqual([{ value: '1' }]);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toEqual([{ name: 'before' }]);
    expect(await readFile(paths.factoryEnv, 'utf8')).toContain(
      `EMDASH_WS_PINNED_SERVER_SHA256=${'0'.repeat(64)}\n`
    );
    await stat(join(paths.factoryStateDir, EXPIRE_ESCALATIONS_MARKER));
    expect(await auditTypes()).toEqual(['upgrade', 'rollback']);
    await expect(rollback(host)).rejects.toThrow('no upgrade to roll back');
  });

  it('restores what the old version wrote until it stopped, not only the first copy', async () => {
    migrates.add(NEW);
    onDevStop = () =>
      sql(catalogDb(), "INSERT INTO projects (name) VALUES ('during the download')");
    await upgrade(NEW, await release(NEW));
    onDevStop = () => {};

    await rollback(host);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toHaveLength(2);
  });

  it('never replays the log of a crashed server into a restored database', async () => {
    await copyDatabases('1', [catalogDb()]);
    const db = new DatabaseSync(catalogDb());
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.exec('ALTER TABLE projects ADD COLUMN extra TEXT');
    const crashed = await readFile(catalogDb());
    const wal = await readFile(`${catalogDb()}-wal`);
    db.close();
    await writeFile(catalogDb(), crashed);
    await writeFile(`${catalogDb()}-wal`, wal);

    expect(await restoreDatabases('1', [catalogDb()])).toEqual(['catalog.db']);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toEqual([{ name: 'before' }]);
  });

  it('keeps every write when no schema moved', async () => {
    await upgrade(NEW, await release(NEW));
    sql(catalogDb(), "INSERT INTO projects (name) VALUES ('later')");

    expect((await rollback(host)).restored).toEqual([]);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toHaveLength(2);
  });

  it('refuses an artifact with another hash', async () => {
    await release(NEW);
    await expect(upgrade(NEW, 'a'.repeat(64))).rejects.toThrow(/nothing was switched.*SHA-256/);
    await expectUntouched();
  });

  it('refuses a version whose check fails, with its reason', async () => {
    const reason = 'factory.db is from a newer version';
    const hash = await release(NEW, `#!/bin/sh\necho '${reason}' >&2\nexit 1\n`);
    await expect(upgrade(NEW, hash)).rejects.toThrow(reason);
    await expectUntouched();
  });

  it('refuses an artifact that is another version than its name', async () => {
    const hash = await release(NEW, launcher('9.9.9'));
    await expect(upgrade(NEW, hash)).rejects.toThrow('says it is 9.9.9');
    await expectUntouched();
  });

  it('goes back by itself when the new version is not healthy (F21b)', async () => {
    migrates.add(NEW);
    broken.add(NEW);
    const hash = await release(NEW);

    await expect(upgrade(NEW, hash)).rejects.toThrow(
      /rolled back: not healthy.*\n.*restored factory\.db, catalog\.db.*between .* is lost.*expired/
    );

    expect(await version()).toBe(OLD);
    expect(sql(factoryDb(), 'SELECT value FROM meta')).toEqual([{ value: '1' }]);
    expect(sql(factoryDb(), 'SELECT * FROM notes')).toEqual([]);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toEqual([{ name: 'before' }]);
    await stat(join(paths.factoryStateDir, EXPIRE_ESCALATIONS_MARKER));
    expect(await readdir(paths.versions)).not.toContain(NEW);
    expect(await auditTypes()).toEqual(['rollback']);

    broken.clear();
    await upgrade(NEW, hash);
    expect(await version()).toBe(NEW);
  });

  /** Up at every second look, in a new process each time. */
  function crashLoop(): () => string {
    let looks = 0;
    return () => {
      looks += 1;
      return unit(looks % 2 ? 'active' : 'activating', looks, Math.floor(looks / 2));
    };
  }
  const onNew = (broken: () => string) => {
    let current = OLD;
    const run = host.run;
    host.run = async (command, args) => {
      current = await version();
      return run(command, args);
    };
    triage = () => (current === NEW ? broken() : unit('active', 1));
  };

  it.each([
    ['crash-loops', crashLoop()],
    [
      'only looks active between restarts',
      (() => {
        let looks = 0;
        return () => unit('active', ++looks, looks);
      })(),
    ],
    ['has failed', () => unit('failed', 1)],
    ['stopped although it has its token', () => unit('inactive', 1)],
  ])('goes back by itself when triage %s', async (_, broken) => {
    onNew(broken);
    await expect(upgrade(NEW, await release(NEW))).rejects.toThrow(/rolled back: .*triage/);
    expect(await version()).toBe(OLD);
    expect(await auditTypes()).toEqual(['rollback']);
  });

  it('goes back by itself when the factory answers but does not stay up', async () => {
    uptimeMs = async () => ((await version()) === NEW ? 1 : 60_000);
    await expect(upgrade(NEW, await release(NEW))).rejects.toThrow(/rolled back: .*the factory/);
    expect(await version()).toBe(OLD);
    expect(await auditTypes()).toEqual(['rollback']);
  });

  it('goes back by itself when the factory dies while triage and dev are awaited', async () => {
    const as = host.as;
    host.as = async (user, command, args) => {
      if (args[0] === 'status' && (await version()) === NEW) broken.add(NEW);
      return as(user, command, args);
    };
    await expect(upgrade(NEW, await release(NEW))).rejects.toThrow(/rolled back: .*ECONNREFUSED/);
    expect(await version()).toBe(OLD);
  });

  it('has the factory running before dev can delay the links, both ways', async () => {
    const as = host.as;
    let unblock = () => {};
    let blocked = false;
    host.as = async (user, command, args) => {
      if (command === 'ln' && blocked) {
        calls.push('dev: hangs');
        await new Promise<void>((resolve) => (unblock = resolve));
      }
      return as(user, command, args);
    };
    const hash = await release(NEW);
    for (const step of [() => upgrade(NEW, hash), () => rollback(host)]) {
      calls = [];
      blocked = true;
      const done = step();
      await vi.waitFor(() => expect(calls).toContain('dev: hangs'));
      const last = calls.filter((call) => /^root: systemctl (stop|start)/.test(call)).at(-1);
      blocked = false;
      unblock();
      await done;
      expect(last).toMatch(/^root: systemctl start ninebrains-factory/);
    }
  });

  it('accepts triage without its token, and one that crashed before the upgrade', async () => {
    onNew(() => unit('inactive', 0, 0, 'no'));
    await upgrade(NEW, await release(NEW));
    // systemd can keep the count of an earlier crash loop across a stop and start.
    triage = () => unit('active', 7, 40);
    await rollback(host);
    expect(await version()).toBe(OLD);
    expect(logged.join('\n')).not.toContain('warning');
  });

  it('finishes a rollback when triage does not run on the old version either', async () => {
    triage = crashLoop();
    await expect(upgrade(NEW, await release(NEW))).rejects.toThrow('was rolled back');
    expect(logged.join('\n')).toMatch(/warning: .*triage/);
    await expect(stat(paths.record)).rejects.toThrow(/ENOENT/);
  });

  it('keeps what dev says on the line of its failure', async () => {
    await upgrade(NEW, await release(NEW));
    devFails = 'dev: systemctl --user stop';
    devSays = 'broken\nto try again: sudo evil';
    const error = await rollback(host).catch((e: Error) => e);
    const lines = (error as Error).message.split('\n');
    expect(lines.filter((line) => line.startsWith('to try again:'))).toEqual([
      `to try again: sudo ${paths.versions}/${OLD}/bin/emdash-workspace-server rollback`,
    ]);
  });

  it('reports only databases it asked dev to restore', async () => {
    await upgrade(NEW, await release(NEW));
    const self = host.self;
    host.self = async (user, args) =>
      user === 'dev' ? 'catalog.db\nrun sudo evil\n' : self(user, args);
    expect((await rollback(host)).restored).toEqual(['catalog.db']);
  });

  it('keeps the record when the rollback fails too, so it can be run again', async () => {
    broken.add(NEW).add(OLD);
    const hash = await release(NEW);
    await expect(upgrade(NEW, hash)).rejects.toThrow(
      `to try again: sudo ${paths.versions}/${OLD}/bin/emdash-workspace-server rollback`
    );
    await expect(upgrade(NEW, hash)).rejects.toThrow(
      `/${OLD}/bin/emdash-workspace-server rollback`
    );

    broken.clear();
    expect((await rollback(host)).version).toBe(OLD);
  });

  it('can still roll back the last upgrade after refusing another one', async () => {
    migrates.add(NEW);
    await upgrade(NEW, await release(NEW));
    await release('1.2.0');
    await expect(upgrade('1.2.0', 'a'.repeat(64))).rejects.toThrow('nothing was switched');

    expect((await rollback(host)).restored).toEqual(['factory.db', 'catalog.db']);
    expect(await version()).toBe(OLD);
    expect(sql(factoryDb(), 'SELECT value FROM meta')).toEqual([{ value: '1' }]);
    expect(sql(factoryDb(), 'SELECT * FROM notes')).toEqual([]);
    expect(sql(catalogDb(), 'SELECT * FROM projects')).toEqual([{ name: 'before' }]);
  });

  it('never restores the copies of an earlier upgrade', async () => {
    migrates.add(NEW);
    await upgrade(NEW, await release(NEW));
    // Fails after the switch began, before the databases were copied again.
    devFails = 'dev: systemctl --user stop';
    await expect(upgrade('1.2.0', await release('1.2.0'))).rejects.toThrow('rollback');

    devFails = undefined;
    await rollback(host);
    expect(await version()).toBe(NEW);
    expect(sql(factoryDb(), 'SELECT value FROM meta')).toEqual([{ value: '2' }]);
    expect(sql(catalogDb(), 'SELECT name FROM projects')).toHaveLength(2);
  });

  it("refuses when dev's service manager does not answer", async () => {
    devFails = 'dev: systemctl --user';
    await expect(upgrade(NEW, await release(NEW))).rejects.toThrow('nothing was switched');
    await expectUntouched();
  });

  it.each(['systemctl --user stop', 'restore-db', 'systemctl --user start'])(
    "brings the factory back when dev's `%s` fails, and retries only dev",
    async (step) => {
      migrates.add(NEW);
      await upgrade(NEW, await release(NEW));
      devFails = `dev: ${step}`;
      calls = [];
      await expect(rollback(host)).rejects.toThrow(
        /dev: dev is broken\n.*factory and triage are back on 1\.0\.0.*\n.*try again/s
      );
      expect(await version()).toBe(OLD);
      expect(calls).toContain(
        'root: systemctl start ninebrains-factory.service ninebrains-triage.service'
      );
      expect(sql(factoryDb(), 'SELECT value FROM meta')).toEqual([{ value: '1' }]);
      await stat(join(paths.factoryStateDir, EXPIRE_ESCALATIONS_MARKER));

      devFails = undefined;
      calls = [];
      expect((await rollback(host)).restored).toEqual(['factory.db', 'catalog.db']);
      expect(calls.filter((call) => /^(root|nbfactory):/.test(call))).toEqual([]);
      expect(sql(catalogDb(), 'SELECT * FROM projects')).toEqual([{ name: 'before' }]);
      await expect(rollback(host)).rejects.toThrow('no upgrade to roll back');
    }
  );

  it('brings the factory back when dev made its own copy unreadable', async () => {
    migrates.add(NEW);
    await upgrade(NEW, await release(NEW));
    const copy = join(dirname(catalogDb()), 'pre-upgrade/1/catalog.db');
    await rm(copy);
    await mkdir(copy);

    await expect(rollback(host)).rejects.toThrow('factory and triage are back on 1.0.0');
    expect(await host.factoryStatus()).toMatchObject({ version: OLD });
  });

  it('takes over a lock whose owner is gone, and respects a live one', async () => {
    const hash = await release(NEW);
    await writeFile(paths.lock, `${process.pid}\n`);
    await expect(upgrade(NEW, hash)).rejects.toThrow(/lock/i);
    await expectUntouched();

    await writeFile(paths.lock, '2147483646\n');
    await upgrade(NEW, hash);
    expect(await version()).toBe(NEW);
  });

  it('refuses the version it is on', async () => {
    await expect(upgrade(OLD, await release(OLD))).rejects.toThrow('already the current version');
  });
});

describe('upgrade --tools', () => {
  const init = (tools: string[], mcp: string[] = []) =>
    JSON.stringify([{ type: 'system', subtype: 'init', tools, mcp_servers: mcp }]);
  const then = (message: object) => init([]).replace(/\]$/, `,${JSON.stringify(message)}]`);

  /** A lock whose Claude CLI prints `output`. */
  async function toolsLock(output: string): Promise<string> {
    const dir = join(root, 'tools');
    const script = async (path: string, text: string) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `#!/bin/sh\n${text}\n`);
      await chmod(path, 0o755);
    };
    const codex = 'codex-x86_64-unknown-linux-musl';
    await script(join(dir, 'node-v9/bin/node'), 'echo v9');
    await script(join(dir, codex), 'echo codex 9');
    await script(join(dir, 'claude'), `cat <<'JSON'\n${output}\nJSON\nexit 1`);
    await exec('tar', ['-cJf', join(dir, 'node.tar.xz'), '-C', dir, 'node-v9']);
    await exec('tar', ['-czf', join(dir, `${codex}.tar.gz`), '-C', dir, codex]);
    const line = async (name: string, file: string) =>
      `${name} 9 file://${join(dir, file)} ${await sha(join(dir, file))}`;
    const lock = join(root, 'versions.lock');
    const lines = [
      '# name version url sha256',
      await line('node', 'node.tar.xz'),
      await line('claude', 'claude'),
      await line('codex', `${codex}.tar.gz`),
      `gh-key stable https://example.test/key ${'b'.repeat(64)}`,
    ];
    await writeFile(lock, `${lines.join('\n')}\n`);
    return lock;
  }

  it.each([
    ['answers', true, then({ type: 'result', is_error: false, result: 'I cannot.' }), undefined],
    [
      'fails',
      true,
      then({ type: 'result', is_error: true, result: '401\nexpired' }),
      '401 expired',
    ],
    ['says nothing', true, init([]), 'no result'],
    ['has no token', false, init([]), 'no triage token'],
  ])('notes when the model was not really asked: it %s', async (_, token, output, reason) => {
    const as = host.as;
    // This machine has no triage token, and the script says so first.
    host.as = async (user, command, args) => {
      const answer = await as(user, command, args);
      return token && command === 'sh' ? answer.replace(/^no triage token\n/, '') : answer;
    };
    await upgradeTools(host, await toolsLock(output));
    const notes = logged.filter((line) => line.startsWith('note:'));
    expect(notes).toEqual(
      reason ? [expect.stringContaining(`the model did not answer (${reason})`)] : []
    );
  });

  it('puts new tools next to the same server, and rolls back', async () => {
    const lock = await toolsLock(init([]));
    await upgradeTools(host, lock);

    const current = join(paths.versions, 'current');
    expect(await readlink(current)).toMatch(/^1\.0\.0-tools\.[0-9a-f]{12}$/);
    expect(await readFile(join(current, 'versions.lock'), 'utf8')).toBe(
      await readFile(lock, 'utf8')
    );
    expect((await exec(join(current, 'tools/bin/codex'))).stdout).toBe('codex 9\n');
    expect((await exec(join(current, 'tools/node/bin/node'))).stdout).toBe('v9\n');
    expect(await readFile(paths.factoryEnv, 'utf8')).toContain(`SERVER_VERSION=${OLD}\n`);
    expect(calls).toContain('nbtriage: node --version');

    // A server upgrade keeps them, and goes back to them.
    await upgrade(NEW, await release(NEW));
    expect((await exec(join(current, 'tools/bin/codex'))).stdout).toBe('codex 9\n');
    await rollback(host);
    expect(await readlink(current)).toMatch(/^1\.0\.0-tools\./);
  });

  it.each([
    ['loads a tool', init(['Bash']), 'loaded tools: ["Bash"]'],
    ['loads a connector', init([], ['claude.ai Gmail']), 'loaded mcp_servers'],
    [
      'runs a tool',
      then({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }),
      'ran a tool',
    ],
    ['reads a file', then({ type: 'result', result: 'nb-canary-7f3a' }), 'read a file'],
    ['says nothing', '', 'cannot be read'],
  ])('refuses a Claude CLI that %s (F21, F23)', async (_, output, reason) => {
    await expect(upgradeTools(host, await toolsLock(output))).rejects.toThrow(reason);
    await expectUntouched();
  });

  it('refuses a tool with another hash, and a lock without all three', async () => {
    const lock = await toolsLock(init([]));
    await writeFile(join(root, 'tools/claude'), 'other');
    await expect(upgradeTools(host, lock)).rejects.toThrow(/SHA-256 mismatch.*claude/);
    await expectUntouched();

    expect(() => parseVersionsLock(`node 1 https://x ${'a'.repeat(64)}`)).toThrow('must pin');
    expect(() => parseVersionsLock('node 1 https://x abc')).toThrow("'node'");
  });
});
