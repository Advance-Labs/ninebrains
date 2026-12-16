import { posix } from 'node:path';

export const SERVICE_UNIT_NAME = 'ninebrains-workspace-server.service';

// sun_path is 108 bytes including the terminating NUL.
const MAX_SOCKET_PATH_BYTES = 107;

export function serviceUnitPath(home: string): string {
  return posix.join(home, '.config', 'systemd', 'user', SERVICE_UNIT_NAME);
}

/**
 * Renders the systemd user unit.
 *
 * - `KillMode=process`: stopping the server must leave the tmux server it spawned running.
 * - `OOMPolicy=continue`: agents share the unit's cgroup, so one running out of memory must not
 *   stop the server.
 * - `SuccessExitStatus=143`: the server exits 143 on SIGTERM.
 */
export function renderServiceUnit(options: { launcher: string; socketPath: string }): string {
  assertUnitPath(options.launcher, 'launcher');
  assertUnitPath(options.socketPath, 'socket');
  if (Buffer.byteLength(options.socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Socket path is longer than ${MAX_SOCKET_PATH_BYTES} bytes: ${options.socketPath}`
    );
  }

  return `# Written by \`emdash-workspace-server service install\`. Reinstalling overwrites edits; use
# \`systemctl --user edit ${SERVICE_UNIT_NAME}\` for overrides.
[Unit]
Description=Ninebrains workspace server

[Service]
Type=simple
ExecStart=${quoteUnitWord(options.launcher)} serve --socket ${quoteUnitArgument(options.socketPath)}
KillMode=process
OOMPolicy=continue
Restart=on-failure
RestartSec=5
SuccessExitStatus=143
TimeoutStopSec=20

[Install]
WantedBy=default.target
`;
}

/** The socket a rendered unit serves, or undefined when the unit is not one of ours. */
export function unitSocketPath(unit: string): string | undefined {
  const match = /^ExecStart="(?:[^"\\]|\\.)*" serve --socket "((?:[^"\\]|\\.)*)"$/m.exec(unit);
  if (match?.[1] === undefined) return undefined;
  return match[1].replace(/\\(.)|%%|\$\$/g, (token, escaped?: string) => escaped ?? token[0] ?? '');
}

/** Quotes one word and escapes `%` specifiers. systemd does not expand `$` in the program path. */
function quoteUnitWord(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%')}"`;
}

/** Arguments also go through `$VAR` expansion, so a literal `$` is doubled. */
function quoteUnitArgument(value: string): string {
  return quoteUnitWord(value).replaceAll('$', '$$$$');
}

function assertUnitPath(value: string, label: string): void {
  if (!posix.isAbsolute(value)) throw new Error(`The ${label} path must be absolute: ${value}`);
  // Control characters would break out of the line.
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`The ${label} path contains a control character`);
  }
}
