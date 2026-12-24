import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const image = resolve(import.meta.dirname, '../image');
const build = join(image, 'build.sh');

const sshKey = `ssh-ed25519 ${'A'.repeat(68)} test@host`;
const valid: Record<string, string> = {
  NB_HOSTNAME: 'nb-host',
  ADMIN_SSH_KEY: sshKey,
  DEV_SSH_KEY: sshKey,
  DESKTOP_FACTORY_KEY: 'k'.repeat(43),
  TS_AUTHKEY_EPHEMERAL: 'false',
  SERVER_VERSION: '1.2.3',
  SERVER_SHA256: 'a'.repeat(64),
  GATEWAY_HOST: 'nb-host.example.ts.net',
  VM_RAM_MB: '10240',
  HYPERVISOR: 'virtualbox',
};

describe.skipIf(process.platform === 'win32')('image/build.sh', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nb-image-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function hostEnv(values: Record<string, string | undefined>): Promise<string> {
    const lines = Object.entries(values).flatMap(([k, v]) => (v === undefined ? [] : `${k}=${v}`));
    await writeFile(join(root, 'host.env'), `# test\n${lines.join('\n')}\n`);
    return join(root, 'host.env');
  }

  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [build, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

  const render = async (values: Record<string, string | undefined>) =>
    run(['--host-env', await hostEnv(values), '--out', join(root, 'out'), '--render-only']);

  it('renders the seed', async () => {
    const result = await render({ ...valid, TS_AUTHKEY: `${'tskey'}-auth-abc-DEF123` });

    expect(result.status, result.stderr).toBe(0);
    const userData = await readFile(join(root, 'out/seed/user-data'), 'utf8');
    expect(userData.startsWith('#cloud-config\n')).toBe(true);
    expect(userData).not.toMatch(/@[A-Z_]+@/);
    // Ubuntu ships an `admin` group, so the user must join it rather than create it.
    expect(userData).toContain('primary_group: admin');
    expect(userData).toContain(sshKey);
    expect(userData).toContain(`${'tskey'}-auth-abc-DEF123`);
    // The seed holds the Tailscale key: owner-only here, and out of `dev`'s reach in the guest.
    expect((await stat(join(root, 'out/seed/user-data'))).mode & 0o077).toBe(0);
    expect(userData).toContain('install -d -m 0700 /root/nb-seed');
    expect(userData).toMatch(/- umount \/root\/nb-seed\n/);
    expect(await readFile(join(root, 'out/seed/meta-data'), 'utf8')).toContain(
      'local-hostname: nb-host\n'
    );
    const conf = await readFile(join(root, 'out/seed/host.conf'), 'utf8');
    expect(conf).toContain("SERVER_SHA256='" + 'a'.repeat(64) + "'");
    expect(conf).not.toContain('tskey');
  });

  it.each([
    [{ TS_AUTHKEY_EPHEMERAL: undefined }, 'TS_AUTHKEY_EPHEMERAL=false'],
    [{ TS_AUTHKEY_EPHEMERAL: 'true' }, 'TS_AUTHKEY_EPHEMERAL=false'],
    [{ ADMIN_SSH_KEY: `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----` }, 'private key or token'],
    [{ DEV_SSH_KEY: `ghp_${'x'.repeat(36)}` }, 'private key or token'],
    [{ GATEWAY_HOST: `${'tskey'}-auth-x` }, 'private key or token'],
    [{ GH_TOKEN: 'abc' }, "unknown key 'GH_TOKEN'"],
    [{ SERVER_SHA256: undefined }, 'SERVER_SHA256'],
    [{ SERVER_SHA256: 'abc' }, 'SERVER_SHA256'],
    [{ ADMIN_SSH_KEY: "ssh-ed25519 AAAA x' y" }, 'ADMIN_SSH_KEY'],
    [{ VM_RAM_MB: '2048' }, 'VM_RAM_MB'],
  ])('refuses %j', async (override, message) => {
    const result = await render({ ...valid, ...override });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it('never runs host.env as shell', async () => {
    const result = await render({ ...valid, GATEWAY_HOST: `$(touch ${root}/ran)` });

    expect(result.status).toBe(1);
    await expect(readFile(join(root, 'ran'))).rejects.toThrow();
  });

  it('fails the build on a lock entry with a wrong hash, before writing any image', async () => {
    const payload = join(root, 'tool');
    await writeFile(payload, 'tool');
    await mkdir(join(root, 'bin'));
    for (const name of ['qemu-img', 'xorriso', 'mke2fs']) {
      await writeFile(join(root, 'bin', name), '#!/bin/sh\nexit 99\n');
      await chmod(join(root, 'bin', name), 0o755);
    }
    const sha = createHash('sha256').update('something else').digest('hex');
    await writeFile(join(root, 'versions.lock'), `node 1.0.0 file://${payload} ${sha}\n`);

    const result = run(['--host-env', await hostEnv(valid), '--out', join(root, 'out')], {
      NB_VERSIONS_LOCK: join(root, 'versions.lock'),
      PATH: `${root}/bin:${process.env.PATH}`,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SHA-256 mismatch for node');
    await expect(readFile(join(root, 'out/seed.iso'))).rejects.toThrow();
  });
});

describe('image units', () => {
  it('ships every unit that provision.sh enables', async () => {
    const provision = await readFile(join(image, 'provision.sh'), 'utf8');
    const shipped = (
      await Promise.all(
        ['units', 'rootfs/etc/systemd/system', 'rootfs/etc/systemd/user'].map((dir) =>
          readdir(join(image, dir))
        )
      )
    ).flat();
    const enabled = provision.match(/ninebrains-[a-z-]+\.(service|timer)/g) ?? [];

    expect(enabled).toContain('ninebrains-backup.timer');
    expect(enabled.filter((unit) => !shipped.includes(unit))).toEqual([]);
  });
});

describe('image custody', () => {
  const read = (path: string) => readFile(join(image, path), 'utf8');
  const unit = (name: string) => read(`rootfs/etc/systemd/system/ninebrains-${name}.service`);

  it('lets the factory write its secret store and reach the triage socket', async () => {
    const factory = await unit('factory');
    const triage = await unit('triage');

    expect(factory).toMatch(/^ReadWritePaths=.* \/var\/lib\/ninebrains-factory\/secrets( |$)/m);
    // The factory joins triage's group: triage itself gains no access to anything of the factory's.
    expect(factory).toContain('\nSupplementaryGroups=nbtriage\n');
    expect(triage).toContain('\nRuntimeDirectory=ninebrains-triage\n');
    expect(triage).toContain('\nRuntimeDirectoryMode=0750\n');
    expect(triage).toContain('\nUMask=0007\n');
    expect(triage).not.toContain('nbfactory');
    expect(await read('provision.sh')).toContain(
      'EMDASH_WS_TRIAGE_SOCKET_PATH=/run/ninebrains-triage/triage.sock'
    );
  });

  it('checks the rendered user-data against the cloud-init schema before booting it', async () => {
    const bootTest = await read('boot-test.sh');

    expect(bootTest).toMatch(
      /\/build\.sh"[^\n]*\ncloud-init schema --config-file "\$work\/out\/seed\/user-data" \|\|/
    );
  });

  it('gives up on an ssh whose guest went away', async () => {
    const opts = /^opts=\((.*)\)$/m.exec(await read('boot-test.sh'))?.[1];

    expect(opts).toContain('-o ServerAliveInterval=5 -o ServerAliveCountMax=3');
  });

  it('limits both units to Unix and IP sockets, and checks it on the booted host', async () => {
    const checks = await read('boot-checks.sh');

    for (const name of ['factory', 'triage']) {
      expect(await unit(name)).toContain('\nRestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\n');
    }
    expect(checks).toContain(`is "families $unit" 'AF_INET AF_INET6 AF_UNIX'`);
  });

  it('points the factory at the append-only audit log', async () => {
    const provision = await read('provision.sh');
    const checks = await read('boot-checks.sh');

    expect(provision).toContain('chattr +a /var/log/ninebrains-audit/audit.log\n');
    expect(provision).toContain(
      'echo "EMDASH_WS_AUDIT_LOG_PATH=/var/log/ninebrains-audit/audit.log"\n'
    );
    expect(checks).toContain('s/^EMDASH_WS_AUDIT_LOG_PATH=//p');
    expect(checks).toContain('test ! -e /var/lib/ninebrains-factory/state/audit');
  });

  it('keeps the audit log readable by the factory and rotated history immutable', async () => {
    const rotate = await read('rootfs/usr/local/lib/ninebrains/audit-rotate.sh');

    expect(await read('provision.sh')).toContain('install -m 0660 -o root -g nbfactory');
    // The factory never creates the log, so the new one replaces the old in one rename.
    expect(rotate).toContain('install -m 0660 -o root -g nbfactory /dev/null .audit.log.new\n');
    expect(rotate).toMatch(/ln audit\.log "\$old"\nmv -f \.audit\.log\.new audit\.log\n/);
    expect(rotate).toMatch(/chmod 0440 "\$old"\nchattr \+i "\$old"\n/);
  });
});

describe.skipIf(process.platform === 'win32')('image worktree reaper', () => {
  it('removes only clean worktrees whose pushed branch is gone or merged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nb-reap-'));
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd,
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
    };
    try {
      const origin = join(root, 'origin.git');
      const repo = join(root, 'home/repo');
      git(root, 'init', '--bare', '-b', 'main', origin);
      git(root, 'clone', origin, repo);
      git(repo, 'commit', '--allow-empty', '-m', 'one');
      git(repo, 'push', '-u', 'origin', 'main');
      git(repo, 'remote', 'set-head', 'origin', 'main');
      for (const name of ['gone', 'merged', 'open', 'local', 'dirty']) {
        const path = join(root, 'home/wt', name);
        git(repo, 'worktree', 'add', '-b', name, path);
        if (name !== 'merged' && name !== 'local') git(path, 'commit', '--allow-empty', '-m', name);
        if (name !== 'local') git(path, 'push', '-u', 'origin', name);
      }
      git(repo, 'push', 'origin', '--delete', 'gone', 'dirty');
      await writeFile(join(root, 'home/wt/dirty/file'), 'unsaved');

      const reaper = join(image, 'rootfs/usr/local/lib/ninebrains/reap-worktrees.sh');
      const result = spawnSync('bash', [reaper, join(root, 'home')], { encoding: 'utf8' });

      expect(result.status, result.stderr).toBe(0);
      expect((await readdir(join(root, 'home/wt'))).sort()).toEqual(['dirty', 'local', 'open']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
