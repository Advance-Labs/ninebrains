import { describe, expect, it } from 'vitest';
import { serverActionWarning } from './server-action-warning';

describe('serverActionWarning', () => {
  it.each(['stop', 'restart', 'update'] as const)('does not interrupt %s with no one else', (a) => {
    expect(serverActionWarning(a, 0, true)).toBeNull();
  });

  it.each(['stop', 'restart', 'update'] as const)('warns before %s with one other', (action) => {
    const warning = serverActionWarning(action, 1, true);
    expect(warning?.description).toContain('1 other connection, usually another computer');
    expect(warning?.description).toContain('running in tmux keep running');
    expect(warning?.description).toContain('Chat sessions lose the reply in progress');
  });

  it('counts several connections', () => {
    expect(serverActionWarning('restart', 3, true)?.description).toContain('3 other connections');
  });

  it.each(['stop', 'restart', 'update'] as const)('warns before %s when unknown', (action) => {
    const warning = serverActionWarning(action, null, undefined);
    expect(warning?.description).toContain('did not say whether other computers are connected');
  });

  it('says what ends when tmux is off, and that a stopped server stays down', () => {
    const description = serverActionWarning('stop', 1, false)?.description;
    expect(description).toContain('tmux is off by default on this machine');
    expect(description).toContain('until the server is started again');
  });
});
