import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const hostSetup = resolve(import.meta.dirname, '../host-setup');
const linuxScript = join(hostSetup, 'setup-linux.sh');
const wslScript = join(hostSetup, 'setup-wsl.sh'); // the old name, kept as a wrapper
const windowsScript = join(hostSetup, 'setup-windows.ps1');

describe('setup-linux.sh', () => {
  it('is valid POSIX shell with LF line endings', async () => {
    const result = spawnSync('sh', ['-n', linuxScript]);

    expect(result.stderr.toString()).toBe('');
    expect(result.status).toBe(0);
    expect(await readFile(resolve(hostSetup, '../.gitattributes'), 'utf8')).toContain(
      '*.sh text eol=lf'
    );
  });

  it.each([
    [[], '--version or --tarball is required'],
    [['--version', '1.2.3', '--tarball', 'a.tar.gz'], 'not both'],
    [['--tarball'], '--tarball requires a value'],
    [['--version', '1.2.3', '--base-url', 'http://mirror.test'], 'must start with https://'],
    [['--version', '1.2.3', '--base-url', 'HTTP://mirror.test'], 'must start with https://'],
    [['--version', '1.2.3', '--base-url', 'mirror.test'], 'must start with https://'],
    [['--nope'], "unknown option '--nope'"],
    [['--version', '1.2.3', '--sha256', 'abc'], 'invalid --sha256'],
    [['--tarball', 'a.tar.gz', '--sha256', 'a'.repeat(64)], '--sha256 goes with --version'],
  ])('rejects %j', (args, message) => {
    const result = spawnSync('sh', [linuxScript, ...args]);

    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain(message);
  });

  it('runs under its old name too', () => {
    const result = spawnSync('sh', [wslScript, '--nope']);

    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("setup-linux: unknown option '--nope'");
  });

  // Fakes stand in for the host, so this passes on CI images without a systemd user session.
  describe.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'on a fake host',
    () => {
      let root: string;

      beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'nb-host-setup-'));
        await mkdir(join(root, 'bin'));
        await mkdir(join(root, 'home'));
        await fake('systemctl', 'exit 0');
        await fake('loginctl', 'echo no');
        await fake('dpkg-query', 'case "$*" in *tmux*) exit 1 ;; *) echo installed ;; esac');
        await fake('apt-get', 'exit 99');
        await fake('sudo', `touch '${root}/sudo-ran'; exit 99`);
        // The real gh writes to ~/.local even for a status check.
        await fake('gh', 'exit 1');
        await fake('curl', `touch '${root}/curl-ran'; exit 99`);
      });

      afterEach(async () => {
        await rm(root, { recursive: true, force: true });
      });

      async function fake(name: string, body: string): Promise<void> {
        await writeFile(join(root, 'bin', name), `#!/bin/sh\n${body}\n`);
        await chmod(join(root, 'bin', name), 0o755);
      }

      const dryRun = (...args: string[]) => setup('--dry-run', ...args);
      const setup = (...args: string[]) =>
        spawnSync('sh', [linuxScript, ...args], {
          encoding: 'utf8',
          env: {
            PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
            HOME: join(root, 'home'),
            XDG_RUNTIME_DIR: root,
            SSHD_CONFIG_DIR: join(root, 'home'),
          },
        });

      it('lists every change for a published version and makes none', async (context) => {
        const result = dryRun('--version', '1.2.3');
        if (result.stdout.includes('systemd is not running')) return context.skip();

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('would run: sudo apt-get install -y tmux\n');
        expect(result.stdout).toContain('/workspace-server/1.2.3/install.sh\n');
        const pinned = dryRun('--version', '1.2.3', '--sha256', 'a'.repeat(64));
        expect(pinned.stdout).toContain(`--version 1.2.3 --sha256 ${'a'.repeat(64)}\n`);
        expect(pinned.stdout).not.toContain('/1.2.3/install.sh');
        expect(result.stdout).toContain('would run: sudo loginctl enable-linger');
        expect(result.stdout).toContain('current/bin/emdash-workspace-server service install\n');
        expect(await readdir(join(root, 'home'))).toEqual([]);
        expect((await readdir(root)).sort()).toEqual(['bin', 'home']);
      });

      it('runs nothing from the release when --sha256 is given', async (context) => {
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const release = join(root, 'mirror/1.2.3');
        const marker = join(root, 'release-code-ran');
        await mkdir(release, { recursive: true });
        await writeFile(join(release, 'install.sh'), `touch '${marker}'\nexit 7\n`);
        await writeFile(
          join(release, `emdash-workspace-server-1.2.3-linux-${arch}.tar.gz`),
          'other'
        );
        await fake('dpkg-query', 'echo installed');
        await rm(join(root, 'bin/curl'));
        const args = ['--version', '1.2.3', '--base-url', `file://${root}/mirror`];

        // Without a pin the release's installer runs, so the marker does show it.
        const unpinned = setup(...args);
        if (unpinned.stdout.includes('systemd is not running')) return context.skip();
        expect(unpinned.status, unpinned.stderr).toBe(7);
        expect(await readdir(root)).toContain('release-code-ran');
        await rm(marker);

        const pinned = setup(...args, '--sha256', 'a'.repeat(64));
        expect(pinned.status, pinned.stderr).toBe(41);
        expect(pinned.stderr).toContain('checksum verification failed');
        expect(await readdir(root)).not.toContain('release-code-ran');
      });

      it.each([
        ['AllowTcpForwarding no', true],
        ['  allowstreamlocalforwarding No', true],
        ['DisableForwarding yes', true],
        ['#AllowTcpForwarding no', false],
        ['AllowTcpForwarding yes', false],
      ])('checks whether sshd lets the desktop through: %s', async (line, blocks) => {
        await writeFile(join(root, 'home/sshd_config'), `Port 22\n${line}\n`);
        const result = dryRun('--version', '1.2.3');
        if (result.stdout.includes('systemd is not running')) return;

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr.includes('sshd blocks forwarding')).toBe(blocks);
        expect(result.stderr.includes(line)).toBe(blocks);
      });

      it('takes the version from a local archive and checks its checksum', async (context) => {
        const tarball = join(root, 'emdash-workspace-server-1.2.4-dev.1-linux-x64.tar.gz');
        await writeFile(tarball, 'archive');
        const result = dryRun('--tarball', tarball);
        if (result.stdout.includes('systemd is not running')) return context.skip();

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('--version 1.2.4-dev.1 --sha256');
        expect(result.stderr).toContain(
          'no emdash-workspace-server-1.2.4-dev.1-linux-x64.tar.gz.sha256'
        );

        await writeFile(`${tarball}.sha256`, `${'0'.repeat(64)}  archive\n`);
        const mismatch = dryRun('--tarball', tarball);
        expect(mismatch.status).toBe(1);
        expect(mismatch.stderr).toContain('does not match its .sha256');
      });
    }
  );
});

// PowerShell alone can take seconds to start.
describe.skipIf(process.platform !== 'win32')('setup-windows.ps1', { timeout: 30_000 }, () => {
  const powershell = (...args: string[]) =>
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args],
      { encoding: 'utf8' }
    );

  it('parses', () => {
    const result = powershell(
      '-Command',
      `$errors = $null; [void][Management.Automation.Language.Parser]::ParseFile('${windowsScript}', [ref]$null, [ref]$errors); $errors.Count`
    );

    expect(result.stdout.trim()).toBe('0');
  });

  it('dry-runs an uninstall without needing the distro or elevation', () => {
    const result = powershell(
      '-File',
      windowsScript,
      '-Distro',
      'nb-test',
      '-Uninstall',
      '-DryRun'
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Task 'Ninebrains WSL keep-alive (nb-test)' is not registered."
    );
  });

  it('refuses a distro name that could change the task command', () => {
    const result = powershell('-File', windowsScript, '-Distro', 'a --exec sh', '-DryRun');

    expect(result.status).not.toBe(0);
  });
});
