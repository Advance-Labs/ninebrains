import path from 'node:path';
import { defineWireComponent } from '@emdash/wire/worker';
import { z } from 'zod';
import { catalogContract } from '#runtimes/catalog/api';
import { createCatalogController } from './api/controller';
import { openSqliteCatalogStore } from './persistence/sqlite-catalog-store';
import { CatalogRuntime } from './runtime';

export const catalogComponentConfigSchema = z.object({
  databasePath: z
    .string()
    .min(1)
    .refine((value) => value === ':memory:' || path.isAbsolute(value), {
      message: 'Catalog database path must be absolute or :memory:',
    }),
});

/** Owns the host catalog and its database. Depends on nothing; nothing on the host depends on it. */
export const catalogComponent = defineWireComponent({
  id: 'catalog',
  contract: catalogContract,
  requirements: {},
  configSchema: catalogComponentConfigSchema,
  create: ({ config, instance, logger, scope }) => {
    const store = openSqliteCatalogStore(config.databasePath);
    scope.add(() => store.close());

    const runtime = new CatalogRuntime({ store, logger });
    scope.add(() => runtime.dispose());

    return instance({ scope, controller: createCatalogController(runtime) });
  },
});
