import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { describe, expect, it } from 'vitest';
import { createInMemoryCatalogGateway } from './in-memory-catalog-gateway';

const host = hostRef('remote', 'ssh-1');
const project = { id: 'p1', createdAt: 1, repositoryWorkspaceId: 'repo-1', name: 'Ninebrains' };

describe('createInMemoryCatalogGateway', () => {
  it('writes to a shared host with the real catalog semantics', async () => {
    const gateway = createInMemoryCatalogGateway(() => 5);
    expect(await gateway.modeFor(host)).toBe('shared');
    await gateway.createProject(host, project);
    expect(await gateway.createProject(host, { ...project, id: 'p2' })).toMatchObject({
      success: true,
      data: { id: 'p1', updatedAt: 5 },
    });
    await gateway.remove(host, { kind: 'project', id: 'p1' });
    expect(await gateway.createProject(host, project)).toEqual({
      success: false,
      error: { type: 'already-deleted', kind: 'project', id: 'p1' },
    });
    expect(gateway.snapshot(host).projects).toEqual({});
  });

  it('keeps hosts apart and refuses writes outside shared mode', async () => {
    const gateway = createInMemoryCatalogGateway();
    const other = hostRef('remote', 'ssh-2');
    await gateway.createProject(host, project);
    expect(gateway.snapshot(other).projects).toEqual({});

    expect(await gateway.modeFor(LOCAL_HOST_REF)).toBe('local');
    expect(await gateway.createProject(LOCAL_HOST_REF, project)).toMatchObject({
      error: { type: 'rejected' },
    });
    gateway.setMode(host, 'unreachable');
    expect(await gateway.createProject(host, project)).toEqual({
      success: false,
      error: { type: 'host-unreachable' },
    });
  });

  it('can fail the next write once', async () => {
    const gateway = createInMemoryCatalogGateway();
    gateway.failNext({ type: 'rejected', message: 'disk full' });
    expect((await gateway.createProject(host, project)).success).toBe(false);
    expect(gateway.snapshot(host).projects).toEqual({});
    expect((await gateway.createProject(host, project)).success).toBe(true);
  });
});
