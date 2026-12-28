import type { Result } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import {
  loadWorkspaceServerConfig,
  type WorkspaceServerConfig,
  type WorkspaceServerConfigError,
} from './config';

describe('loadWorkspaceServerConfig', () => {
  it('defaults to the serve command over stdio', () => {
    const config = expectLoaded(loadWorkspaceServerConfig([], {}));

    expect(config).toEqual({
      command: 'serve',
      appVersion: '0.0.0',
      serve: { kind: 'stdio' },
    });
  });

  // Ninebrains: software-factory keys.
  it('leaves unset factory keys out and reads them from EMDASH_WS_', () => {
    const config = expectLoaded(
      loadWorkspaceServerConfig(['factory'], {
        EMDASH_WS_FACTORY_ENABLED: 'true',
        EMDASH_WS_AUDIT_LOG_PATH: '/var/log/ninebrains-audit/audit.log',
        EMDASH_WS_GATEWAY_LISTEN: '127.0.0.1:443',
        EMDASH_WS_PINNED_SERVER_SHA256: 'a'.repeat(64),
      })
    );

    expect(config).toEqual({
      command: 'factory',
      appVersion: '0.0.0',
      serve: { kind: 'socket', path: undefined },
      factory: {
        enabled: true,
        auditLogPath: '/var/log/ninebrains-audit/audit.log',
        gatewayListen: '127.0.0.1:443',
        pinnedServerSha256: 'a'.repeat(64),
      },
    });
  });

  // Ninebrains: factory commands parse their own argv.
  it.each([
    ['authorize-desktop', 'abc'],
    ['doctor', '--audit'],
  ] as const)('passes %s %s through to the command', (command, arg) => {
    const config = expectLoaded(loadWorkspaceServerConfig([command, arg], {}));

    expect(config).toMatchObject({ command, args: [arg] });
  });

  it('preserves legacy socket serving args', () => {
    const config = expectLoaded(loadWorkspaceServerConfig(['--socket', '/tmp/workspace.sock'], {}));

    expect(config).toEqual({
      command: 'serve',
      appVersion: '0.0.0',
      serve: { kind: 'socket', path: '/tmp/workspace.sock' },
    });
  });

  it('defaults lifecycle commands to socket mode', () => {
    const config = expectLoaded(loadWorkspaceServerConfig(['start'], {}));

    expect(config).toEqual({
      command: 'start',
      appVersion: '0.0.0',
      serve: { kind: 'socket', path: undefined },
    });
  });

  it('parses service actions with a socket', () => {
    const config = expectLoaded(
      loadWorkspaceServerConfig(['service', 'install', '--socket', '/tmp/workspace.sock'], {})
    );

    expect(config).toEqual({
      command: 'service',
      serviceAction: 'install',
      appVersion: '0.0.0',
      serve: { kind: 'socket', path: '/tmp/workspace.sock' },
    });
  });

  it.each([[['service']], [['service', 'restart']], [['service', '--socket']]])(
    'rejects %j without a known service action',
    (argv) => {
      expect(loadWorkspaceServerConfig(argv, {})).toMatchObject({
        success: false,
        error: { type: 'args', message: 'service requires one of: install, uninstall, status' },
      });
    }
  );

  it('rejects unknown commands', () => {
    const result = loadWorkspaceServerConfig(['restart'], {});

    expect(result).toMatchObject({
      success: false,
      error: {
        type: 'args',
        message: "Unknown command 'restart'",
      },
    });
  });

  it('rejects stdio for lifecycle commands', () => {
    const result = loadWorkspaceServerConfig(['status', '--stdio'], {});

    expect(result).toMatchObject({
      success: false,
      error: {
        type: 'args',
        message: 'status only supports socket mode',
      },
    });
  });
});

function expectLoaded(
  result: Result<WorkspaceServerConfig, WorkspaceServerConfigError>
): WorkspaceServerConfig {
  if (!result.success) throw new Error(`Expected config to load: ${String(result.error)}`);
  return result.data;
}
