import { describe, expect, it } from 'vitest';
import { renderServiceUnit, serviceUnitPath, unitSocketPath } from './systemd-unit';

const launcher = '/home/dev/.ninebrains/workspace-server/current/bin/emdash-workspace-server';
const socketPath = '/home/dev/.ninebrains/workspace-server/run/workspace.sock';

describe('systemd unit', () => {
  it('renders the service contract', () => {
    const lines = renderServiceUnit({ launcher, socketPath }).split('\n');

    expect(lines).toEqual(
      expect.arrayContaining([
        `ExecStart="${launcher}" serve --socket "${socketPath}"`,
        'KillMode=process',
        'OOMPolicy=continue',
        'Restart=on-failure',
        'SuccessExitStatus=143',
        'WantedBy=default.target',
      ])
    );
  });

  it('quotes paths so systemd reads them literally', () => {
    const unit = renderServiceUnit({
      launcher: '/h/a b%c$d"e\\f/server',
      socketPath: '/h/a b%c$d"e\\f/ws.sock',
    });

    // systemd leaves `$` alone in the program path but expands it in arguments.
    expect(unit).toContain(
      String.raw`ExecStart="/h/a b%%c$d\"e\\f/server" serve --socket "/h/a b%%c$$d\"e\\f/ws.sock"`
    );
    expect(unitSocketPath(unit)).toBe('/h/a b%c$d"e\\f/ws.sock');
  });

  it.each(['/tmp/a%%b$$c', String.raw`/tmp/a\"b\\`, '/tmp/$&x'])(
    'round-trips the socket path %s',
    (path) => {
      expect(unitSocketPath(renderServiceUnit({ launcher, socketPath: path }))).toBe(path);
    }
  );

  it('refuses paths that could not work or would add directives', () => {
    expect(() => renderServiceUnit({ launcher, socketPath: 'run/ws.sock' })).toThrow('absolute');
    expect(() => renderServiceUnit({ launcher, socketPath: '/tmp/a\nExecStart=/bin/x' })).toThrow(
      'control character'
    );
    expect(() => renderServiceUnit({ launcher, socketPath: `/${'a'.repeat(107)}` })).toThrow(
      'longer than 107 bytes'
    );
  });

  it('does not recognize a foreign unit', () => {
    expect(unitSocketPath('[Service]\nExecStart=/usr/bin/other serve\n')).toBeUndefined();
  });

  it('lives in the systemd user directory', () => {
    expect(serviceUnitPath('/home/dev')).toBe(
      '/home/dev/.config/systemd/user/ninebrains-workspace-server.service'
    );
  });
});
