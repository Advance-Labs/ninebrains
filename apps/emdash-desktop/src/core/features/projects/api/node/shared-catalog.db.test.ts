import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSharedFirst } from './shared-catalog';

describe('shared catalog resolver', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
  });
  afterEach(() => fixture.close());

  it('hands a shared host its catalog', async () => {
    const write = vi.fn(async () => ok<void>());
    expect(await writeSharedFirst(shared.catalogs, 'project-1', write)).toEqual(ok(undefined));
    expect(write).toHaveBeenCalledOnce();
  });

  it('leaves a server without a catalog to the local path', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    const write = vi.fn(async () => ok<void>());
    expect((await writeSharedFirst(shared.catalogs, 'project-1', write)).success).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses with the host name when the host is not connected', async () => {
    shared.gateway.setMode(shared.host, 'unreachable');
    const write = vi.fn(async () => ok<void>());
    expect(await writeSharedFirst(shared.catalogs, 'project-1', write)).toEqual({
      success: false,
      error: {
        type: 'shared-host-unreachable',
        message: 'Zephyr is offline. Reconnect it and try again.',
      },
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('never asks the gateway about this computer', async () => {
    const modeFor = vi.spyOn(shared.gateway, 'modeFor');
    expect(await shared.catalogs.forHost(LOCAL_HOST_REF)).toEqual(ok(null));
    expect(modeFor).not.toHaveBeenCalled();
  });

  it('resolves an unknown project to the local path so callers report it as missing', async () => {
    expect(await shared.catalogs.forProject('missing')).toEqual(ok(null));
  });

  it('words a record deleted elsewhere for the user', async () => {
    const catalog = await shared.catalogs.forHost(hostRef('remote', 'zephyr'));
    if (!catalog.success || !catalog.data) throw new Error('expected a shared host');
    shared.gateway.failNext({ type: 'already-deleted', kind: 'conversation-link', id: 'c' });
    expect(await catalog.data.updateTask('t', { name: 'x' })).toEqual({
      success: false,
      error: {
        type: 'shared-host-deleted',
        message: 'This conversation was already deleted on Zephyr.',
      },
    });
  });
});
