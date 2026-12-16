import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ssh2, { type ConnectConfig } from 'ssh2';
import { workspaceServerLayout } from '@core/services/hosts/node/workspace-server/layout';

const exec = promisify(execFile);
const REPOSITORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../../..'
);
const BUILT_SERVER = path.join(REPOSITORY, 'apps/workspace-server/dist/index.mjs');
const VERSION = '9.9.9';

/**
 * Why the shared-host scenarios cannot run here, or null when they can. CI sets
 * EMDASH_TEST_REQUIRE_SHARED_HOST=1, which turns any reason into a failure instead of a skip.
 */
export function sharedHostUnavailable(): string | null {
  const reason = unavailableReason();
  if (reason && process.env['EMDASH_TEST_REQUIRE_SHARED_HOST'] === '1') {
    throw new Error(`The shared-host scenarios are required but cannot run: ${reason}`);
  }
  return reason;
}

function unavailableReason(): string | null {
  if (process.platform === 'win32') {
    return 'Windows has no Unix sockets for the workspace server. Run this in WSL or on Linux.';
  }
  if (!commandWorks('tmux', ['-V'])) return 'tmux is not installed.';
  if (!existsSync(BUILT_SERVER)) {
    return 'The workspace server is not built. Run `pnpm exec nx run @emdash/workspace-server:build`.';
  }
  const nativeModules = `const r = require('node:module').createRequire(${JSON.stringify(BUILT_SERVER)});
    new (r('better-sqlite3'))(':memory:').close(); r('node-pty');`;
  if (!commandWorks(process.execPath, ['-e', nativeModules])) {
    return 'better-sqlite3 or node-pty has no build for this Node version.';
  }
  return null;
}

function commandWorks(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export type TestHost = Awaited<ReturnType<typeof createTestHost>>;

/**
 * One real workspace server under a temporary home directory, reached over real SSH. By default the
 * SSH server runs in this process: it runs commands with that home and forwards Unix sockets, which
 * is all a desktop needs. Set EMDASH_TEST_SSHD to the path of an OpenSSH `sshd` to use that instead.
 */
export async function createTestHost(options: { serverEntry?: string } = {}) {
  // Unix socket paths are limited to 107 bytes, so the directory name stays short.
  const home = await mkdtemp(path.join(os.tmpdir(), 'sh-'));
  const layout = workspaceServerLayout(home);
  const binDirectory = path.join(home, 'bin');
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: 'tester',
    LOGNAME: 'tester',
    SHELL: '/bin/bash',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    PATH: `${binDirectory}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    TMPDIR: path.join(home, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const directory of [
    binDirectory,
    env['TMPDIR'],
    path.join(home, 'tmux'),
    layout.runDirectory,
  ]) {
    if (directory) await mkdir(directory, { recursive: true });
  }
  await writeFile(
    path.join(home, '.gitconfig'),
    '[user]\n\tname = Tester\n\temail = tester@example.invalid\n[init]\n\tdefaultBranch = main\n'
  );

  const sh = async (script: string) =>
    (await exec('/bin/sh', ['-c', script], { env, cwd: home })).stdout.trim();

  /** Installs the launcher a desktop would find after installing this version. */
  const install = async (entry = BUILT_SERVER) => {
    const launcher = layout.versionLauncher(VERSION);
    await mkdir(path.dirname(launcher), { recursive: true });
    await writeFile(
      launcher,
      `#!/bin/sh\nexport npm_package_version=${VERSION}\nexec '${process.execPath}' '${entry}' "$@"\n`
    );
    await chmod(launcher, 0o755);
    await rm(layout.currentLink, { force: true });
    await symlink(`versions/${VERSION}`, layout.currentLink);
  };
  await install(options.serverEntry);

  /** Puts an executable on the host's PATH. */
  const addCommand = async (name: string, script: string) => {
    await writeFile(path.join(binDirectory, name), script);
    await chmod(path.join(binDirectory, name), 0o755);
  };
  // Sessions get an allowlisted environment without TMUX_TMPDIR, so the variable alone would leave
  // them on this user's real tmux server.
  const tmux = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  const tmuxDirectory = path.join(home, 'tmux');
  await addCommand('tmux', `#!/bin/sh\nTMUX_TMPDIR='${tmuxDirectory}' exec '${tmux}' "$@"\n`);

  const server = (action: 'start' | 'stop' | 'status') =>
    sh(`'${layout.currentLauncher}' ${action} --socket '${layout.socketPath}'`);

  const sshd = process.env['EMDASH_TEST_SSHD'];
  const ssh = sshd ? await startOpenSsh(sshd, env) : await startSshServer(env);
  await server('start');

  return {
    home,
    env,
    sh,
    server,
    install,
    binDirectory,
    connectConfig: ssh.connectConfig,
    log: () => readFile(`${layout.socketPath}.log`, 'utf8').catch(() => ''),
    /** A repository with one commit on `main`. Returns its path. */
    async addRepository(name: string): Promise<string> {
      const directory = path.join(home, name);
      await sh(
        `git init -q '${directory}' && cd '${directory}' && echo hi > README.md && git add . && git commit -qm init`
      );
      return directory;
    },
    addCommand,
    async dispose(): Promise<void> {
      await ssh.close();
      await server('stop').catch(() => {});
      await sh(`for s in '${tmuxDirectory}'/tmux-*/*; do tmux -S "$s" kill-server; done`).catch(
        () => {}
      );
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

/** OpenSSH as this user, on loopback, with keys made for this run. */
async function startOpenSsh(sshd: string, env: NodeJS.ProcessEnv) {
  const directory = path.join(env['HOME'] ?? '', 'sshd');
  await mkdir(directory, { mode: 0o700 });
  const hostKey = generateKey();
  const userKey = generateKey();
  await writeFile(path.join(directory, 'host'), hostKey.private, { mode: 0o600 });
  await writeFile(path.join(directory, 'user.pub'), userKey.public);
  const port = await freePort();
  await writeFile(
    path.join(directory, 'config'),
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${directory}/host`,
      'PidFile none',
      `AuthorizedKeysFile ${directory}/user.pub`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'StrictModes no',
      `SetEnv ${Object.entries(env)
        .map(([name, value]) => `${name}=${value}`)
        .join(' ')}`,
      '',
    ].join('\n')
  );
  const child = spawn(sshd, ['-D', '-e', '-f', path.join(directory, 'config')], {
    stdio: 'ignore',
  });
  await waitForPort(port);
  const connectConfig: ConnectConfig = {
    host: '127.0.0.1',
    port,
    username: os.userInfo().username,
    privateKey: userKey.private,
    readyTimeout: 10_000,
  };
  return {
    connectConfig,
    close: async () => {
      child.kill();
    },
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => resolve(true)).once('error', () => resolve(false));
      socket.once('connect', () => socket.destroy());
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Nothing is listening on port ${port}`);
}

/** ssh2 now and then writes an ed25519 key that it cannot read back. */
function generateKey(): { private: string; public: string } {
  for (;;) {
    const key = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(key.private) instanceof Error)) return key;
  }
}

async function startSshServer(env: NodeJS.ProcessEnv) {
  const hostKey = generateKey().private;
  const clients = new Set<ssh2.Connection>();
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (context) => context.accept());
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, { command }) => {
        const channel = acceptExec();
        const child = spawn('/bin/sh', ['-c', command], { env, cwd: env['HOME'] });
        channel.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.on('close', (code) => {
          channel.exit(code ?? 1);
          channel.end();
        });
      });
    });
    client.on('openssh.streamlocal', (accept, reject, { socketPath }) => {
      const socket = net.connect(socketPath);
      socket.once('error', () => reject());
      socket.once('connect', () => {
        const channel = accept();
        socket.on('error', () => channel.destroy());
        channel.on('error', () => socket.destroy());
        socket.on('close', () => channel.end());
        channel.on('close', () => socket.destroy());
        channel.pipe(socket).pipe(channel);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const connectConfig: ConnectConfig = {
    host: '127.0.0.1',
    port,
    username: 'tester',
    password: 'unused',
    readyTimeout: 10_000,
  };
  const dropConnections = () => {
    for (const client of clients) client.end();
  };
  return {
    connectConfig,
    close: () => {
      dropConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
