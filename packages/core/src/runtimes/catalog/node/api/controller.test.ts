import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it } from 'vitest';
import { catalogContract } from '#runtimes/catalog/api';
import { CatalogRuntime } from '../runtime';
import { createInMemoryCatalogStore } from '../store';
import { createCatalogController } from './controller';

describe('catalog contract', () => {
  it('publishes mutations through the records live model', async () => {
    const runtime = new CatalogRuntime({ store: createInMemoryCatalogStore() });
    const wire = createTestWire(catalogContract, createCatalogController(runtime));
    const records = remote(catalogContract.records, wire.client.records);
    try {
      const created = await wire.client.createProject({
        id: 'p1',
        createdAt: 1,
        repositoryWorkspaceId: 'repo-1',
        name: 'Ninebrains',
      });
      expect(created).toMatchObject({ success: true, data: { id: 'p1', revision: 1 } });

      const state = records(undefined).states.snapshot;
      await state.refresh();
      expect(snapshot(state).value).toMatchObject({
        hostId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        projects: { p1: { name: 'Ninebrains' } },
        tasks: {},
      });
    } finally {
      await records.dispose();
      wire.dispose();
      runtime.dispose();
    }
  });
});
