import { describe, expect, it } from 'vitest';
import { startFailureReason } from './failure-reason';

const damaged = 'The catalog database at /state/catalog.db cannot be read and was left in place';

describe('startFailureReason', () => {
  it('prefers the error a worker logged over the closing line', () => {
    const log = [
      '{"level":"info","msg":"starting"}',
      JSON.stringify({ level: 'error', error: damaged, msg: 'component worker failed to start' }),
      '{"level":"error","code":1,"msg":"worker process exited"}',
      'workspace-server failed: Worker exited before ready (code 1)',
    ].join('\n');
    expect(startFailureReason(log)).toBe(damaged);
  });

  it('uses the closing line when nothing was logged', () => {
    expect(startFailureReason('noise\nworkspace-server failed: EACCES /run\n')).toBe('EACCES /run');
  });

  it('reads error objects and hides secrets', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const reason = startFailureReason(
      JSON.stringify({ level: 'error', error: { message: `Bad token ${token}` } })
    );
    expect(reason).toContain('Bad token');
    expect(reason).not.toContain(token);
  });

  it('is undefined when the log says nothing', () => {
    expect(startFailureReason('wire socket listening at /run/x\n{oops')).toBeUndefined();
  });
});
