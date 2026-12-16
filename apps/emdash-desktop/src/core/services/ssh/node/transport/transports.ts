import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { Duplex, type Readable, type Writable } from 'node:stream';
import { MANAGED_KNOWN_HOSTS, type JumpHostSshConfig } from '../host-keys/jump-host-trust';
import { hostKeyRejectionFromStderr } from './host-key-rejection';
import { parseProxyJumpSpec, splitProxyJumpSpec } from './proxy-jump-spec';

type SshChild = ChildProcessByStdio<Writable, Readable, Readable>;

export interface ProxyTokens {
  host: string;
  port: number;
  username: string;
  originalHost?: string;
}

export interface TransportResult {
  sock: Duplex;
  cleanup: () => void;
  process: SshChild;
  debugLogs: string[];
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: { shell?: boolean; cwd?: string; stdio: ['pipe', 'pipe', 'pipe'] }
) => SshChild;

type TerminableProcess = {
  exitCode: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
};

type TimerApi = {
  setTimeout(callback: () => void, ms: number): { unref?: () => void };
};

const DEFAULT_SSH_ARGS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
];

const SAFE_HOSTNAME = /^[a-zA-Z0-9._\-[\]:]+$/;
const SAFE_USERNAME = /^[a-zA-Z0-9._\-@]+$/;
const SAFE_SSH_ALIAS = /^[A-Za-z0-9._@%+:/[\]-]+$/;
const MAX_DEBUG_LOG_LINES = 64;
/** How long a closed stdout waits for the exit status and stderr that explain it. */
const EXIT_REASON_GRACE_MS = 500;

function hasExited(child: TerminableProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function terminateProxyChild(
  child: TerminableProcess,
  timerApi: TimerApi = { setTimeout }
): void {
  if (hasExited(child)) return;
  child.kill('SIGTERM');
  const timer = timerApi.setTimeout(() => {
    if (!hasExited(child)) child.kill('SIGKILL');
  }, 3_000);
  timer.unref?.();
}

export function childToDuplex(
  child: SshChild,
  /** A more specific reason for a failed exit, read from the process output. */
  explainExit: () => Error | undefined = () => undefined
): Duplex {
  const duplex = new Duplex({
    allowHalfOpen: true,
    read() {
      child.stdout.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      child.stdin.write(chunk, (error) => callback(error ?? undefined));
    },
    final(callback) {
      child.stdin.end(callback);
    },
    destroy(error, callback) {
      terminateProxyChild(child);
      callback(error);
    },
  });

  let endTimer: NodeJS.Timeout | undefined;
  let ended = false;
  const endStream = () => {
    clearTimeout(endTimer);
    if (ended || duplex.destroyed) return;
    ended = true;
    duplex.push(null);
  };

  child.stdout.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) child.stdout.pause();
  });
  // Ninebrains: stdout usually ends just before the process exits. Reporting a plain end of stream
  // first would hide a refused host key behind "connection lost", which is retried.
  child.stdout.once('end', () => {
    endTimer = setTimeout(endStream, EXIT_REASON_GRACE_MS);
    endTimer.unref?.();
  });
  child.stdout.once('error', (error) => duplex.destroy(error));
  child.stdin.once('error', (error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
      duplex.destroy(error);
    }
  });
  child.once('error', (error) => duplex.destroy(error));
  child.once('close', (code, signal) => {
    clearTimeout(endTimer);
    if (duplex.destroyed) return;
    if (code === 0) {
      endStream();
      return;
    }
    const reason = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
    duplex.destroy(explainExit() ?? new Error(`Proxy process exited with ${reason}`));
  });

  return duplex;
}

export function buildProxyJumpArgs(
  jumpSpec: string,
  destHost: string,
  destPort: number,
  configFile?: string
): string[] {
  const jumps = splitProxyJumpSpec(jumpSpec);
  const last = parseProxyJumpSpec(jumpSpec).at(-1);
  if (!last) {
    throw new Error('ProxyJump is empty');
  }

  const precedingJumps = jumps.slice(0, -1);
  const args = [...(configFile ? ['-F', configFile] : []), ...DEFAULT_SSH_ARGS];

  if (precedingJumps.length > 0) {
    args.push('-J', precedingJumps.join(','));
  }
  if (last.port !== undefined) {
    args.push('-p', String(last.port));
  }
  args.push('-W', `${destHost}:${destPort}`);
  args.push(last.user ? `${last.user}@${last.host}` : last.host);
  return args;
}

export function expandProxyCommandTokens(command: string, tokens: ProxyTokens): string {
  if (!SAFE_HOSTNAME.test(tokens.host)) {
    throw new Error(`Resolved hostname contains unsafe characters: ${tokens.host}`);
  }
  if (!SAFE_USERNAME.test(tokens.username)) {
    throw new Error(`Resolved username contains unsafe characters: ${tokens.username}`);
  }
  if (!Number.isInteger(tokens.port) || tokens.port <= 0) {
    throw new Error(`Resolved port is invalid: ${tokens.port}`);
  }
  if (
    tokens.originalHost !== undefined &&
    (tokens.originalHost.startsWith('-') || !SAFE_SSH_ALIAS.test(tokens.originalHost))
  ) {
    throw new Error(`Original host contains unsafe characters: ${tokens.originalHost}`);
  }

  return command
    .replace(/%%/g, '\0')
    .replace(/%([A-Za-z])/g, (_match, token: string) => {
      switch (token) {
        case 'h':
          return tokens.host;
        case 'p':
          return String(tokens.port);
        case 'r':
          return tokens.username;
        case 'n':
          return tokens.originalHost ?? tokens.host;
        default:
          return '';
      }
    })
    .replace(/\0/g, '%');
}

function createTransport(
  child: SshChild,
  managedKnownHosts?: string,
  unchecked?: readonly string[]
): TransportResult {
  const debugLogs: string[] = [];
  const sock = childToDuplex(child, () =>
    hostKeyRejectionFromStderr(debugLogs, managedKnownHosts, unchecked)
  );
  let cleanedUp = false;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    const lines = chunk
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    debugLogs.push(...lines);
    if (debugLogs.length > MAX_DEBUG_LOG_LINES) {
      debugLogs.splice(0, debugLogs.length - MAX_DEBUG_LOG_LINES);
    }
  });

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    sock.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    terminateProxyChild(child);
  };

  return { sock, cleanup, process: child, debugLogs };
}

export function spawnProxyJump(
  jumpSpec: string,
  destHost: string,
  destPort: number,
  sshConfig: JumpHostSshConfig,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  const args = buildProxyJumpArgs(jumpSpec, destHost, destPort, sshConfig.file);
  return createTransport(
    spawnProcess('ssh', args, { cwd: sshConfig.cwd, stdio: ['pipe', 'pipe', 'pipe'] }),
    MANAGED_KNOWN_HOSTS,
    sshConfig.unchecked
  );
}

export function spawnProxyCommand(
  command: string,
  tokens: ProxyTokens,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  return spawnProxyCommandWithShell(command, tokens, spawnProcess);
}

export function spawnProxyCommandWithShell(
  command: string,
  tokens: ProxyTokens,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  const expanded = expandProxyCommandTokens(command, tokens);
  return createTransport(
    spawnProcess(expanded, [], { shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
  );
}
