import type { Job } from '@ninebrains/brain-core';
import { expect, it, vi } from 'vitest';
import { DEFAULT_FACTORY_STATE } from '@core/features/brain/contributions/settings';
import { createFactoryReadiness } from './factory-readiness';

it('holds every factory job until its issue and its base CI have been read', async () => {
  const readiness = createFactoryReadiness();
  const job = {} as Job;
  const { pause } = DEFAULT_FACTORY_STATE;
  // Boot: the dispatcher runs before intake and the credentials exist.
  expect(readiness.ready(job, pause)).toBe(false);
  await readiness.onResume();

  const isCurrent = vi.fn(() => false);
  const baseRead = vi.fn(() => false);
  const syncAfterResume = vi.fn(async () => {});
  readiness.bind({ intake: { isCurrent, syncAfterResume }, landing: { baseRead } });
  expect(readiness.ready(job, pause)).toBe(false);
  expect(isCurrent).toHaveBeenCalledWith(job, pause.at);
  isCurrent.mockReturnValue(true);
  expect(readiness.ready(job, pause)).toBe(false);
  baseRead.mockReturnValue(true);
  expect(readiness.ready(job, pause)).toBe(true);

  await readiness.onResume();
  expect(syncAfterResume).toHaveBeenCalledOnce();
});
