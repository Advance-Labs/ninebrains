import path from 'node:path';
import { defineWireComponent } from '@emdash/wire/worker';
import { z } from 'zod';
import { catalogContract } from '#runtimes/catalog/api';
import { createCatalogController } from './api/controller';
import { CatalogRuntime } from './runtime';
import { createInMemoryCatalogStore } from './store';

export const catalogComponentConfigSchema = z.object({
  databasePath: z
    .string()
    .min(1)
    .refine((value) => value === ':memory:' || path.isAbsolute(value), {
      message: 'Catalog database path must be absolute or :memory:',
    }),
});

/** Owns the host catalog. Depends on nothing; nothing on the host depends on it. */
export const catalogComponent = defineWireComponent({
  id: 'catalog',
  contract: catalogContract,
  requirements: {},
  configSchema: catalogComponentConfigSchema,
  create: ({ instance, logger, scope }) => {
    // Shared-host lane B replaces this with SQLite at `config.databasePath`.
    const store = createInMemoryCatalogStore();
    scope.add(() => store.close());

    const runtime = new CatalogRuntime({ store, logger });
    scope.add(() => runtime.dispose());

    return instance({ scope, controller: createCatalogController(runtime) });
  },
});
