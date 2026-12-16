import { describe, expect, it } from 'vitest';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '#primitives/host/api';
import { hostFileRef, parseAbsolute } from '#primitives/path/api';
import type { TerminalKey, TerminalSessionState } from './schemas';
import { findTerminalSession, terminalSessionKey } from './session-key';

function key(host: HostRef, path: string, id: string): TerminalKey {
  const parsed = parseAbsolute(path, { profile: { style: 'posix' } });
  if (!parsed.success) throw new Error(parsed.error.message);
  return { workspace: hostFileRef(host, parsed.data), id };
}

const windows = key(hostRef('remote', 'windows-connection'), '/work/repo', 'p1:t1:terminal-1');
const mac = key(hostRef('remote', 'mac-connection'), '/work/repo', 'p2:t1:terminal-1');

describe('terminalSessionKey', () => {
  it('is equal for two desktops with different host refs and project ids', () => {
    expect(terminalSessionKey(windows)).toBe(terminalSessionKey(mac));
  });

  it('differs by workspace path and by terminal id', () => {
    const base = terminalSessionKey(windows);
    expect(terminalSessionKey(key(LOCAL_HOST_REF, '/work/other', 'p1:t1:terminal-1'))).not.toBe(
      base
    );
    expect(terminalSessionKey(key(LOCAL_HOST_REF, '/work/repo', 'p1:t1:terminal-2'))).not.toBe(
      base
    );
  });

  it('accepts ids without separators', () => {
    expect(terminalSessionKey(key(LOCAL_HOST_REF, '/work/repo', 'terminal-1'))).toBe(
      terminalSessionKey(windows)
    );
  });
});

describe('findTerminalSession', () => {
  const session: TerminalSessionState = {
    key: windows,
    status: 'running',
    startCount: 1,
    cols: 80,
    rows: 24,
    startedAt: 1,
  };

  it('finds a session indexed by the shared key or by an older server key', () => {
    const wanted = terminalSessionKey(mac);
    expect(findTerminalSession({ [wanted]: session }, wanted)).toBe(session);
    expect(findTerminalSession({ 'remote:windows-connection:x': session }, wanted)).toBe(session);
    expect(findTerminalSession({}, wanted)).toBeUndefined();
  });
});
