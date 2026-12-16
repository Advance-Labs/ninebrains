import { homedir } from 'node:os';
import { join } from 'node:path';

// Ninebrains: the managed root, shared with install.sh and the desktop's workspaceServerLayout().
const WORKSPACE_SERVER_ROOT = join('.ninebrains', 'workspace-server');

export const DEFAULT_WORKSPACE_SERVER_SOCKET_PATH = defaultSocketPath(homedir());

export function defaultSocketPath(home: string): string {
  return join(home, WORKSPACE_SERVER_ROOT, 'run', 'workspace.sock');
}

export function managedLauncherPath(home: string): string {
  return join(home, WORKSPACE_SERVER_ROOT, 'current', 'bin', 'emdash-workspace-server');
}

export type DaemonPaths = {
  socketPath: string;
  pidPath: string;
  lockPath: string;
  logPath: string;
};

export function daemonPaths(socketPath = DEFAULT_WORKSPACE_SERVER_SOCKET_PATH): DaemonPaths {
  return {
    socketPath,
    pidPath: `${socketPath}.pid`,
    lockPath: `${socketPath}.lock`,
    logPath: `${socketPath}.log`,
  };
}
