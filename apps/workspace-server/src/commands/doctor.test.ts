import { afterEach, expect, it, vi } from 'vitest';
import { loadWorkspaceServerConfig } from '../config';
import { runDoctor } from '../daemon/host-doctor';
import { run } from './doctor';

vi.mock('../daemon/host-doctor', () => ({ runDoctor: vi.fn(async () => true) }));
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  [{ EMDASH_WS_BACKUP_TARGET: '/srv/backups' }, '/srv/backups'],
  [{}, '/mnt/nb-backups'],
])('looks for backups where %j says', async (env, backups) => {
  vi.spyOn(process, 'getuid').mockReturnValue(0);
  const doctor = vi.mocked(runDoctor).mockResolvedValue(true);
  const config = loadWorkspaceServerConfig(['doctor'], env, []);
  if (!config.success) throw new Error('config');
  await run(config.data);
  expect(doctor.mock.lastCall?.[0].paths.backups).toBe(backups);
});
