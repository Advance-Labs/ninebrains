import type { WireComponentWorkerCreateOptions } from '@emdash/wire/worker';
import type { z } from 'zod';
import { catalogComponent, type catalogComponentConfigSchema } from './component';

type CatalogWorkerOptions = WireComponentWorkerCreateOptions<
  (typeof catalogComponent)['requirements'],
  z.infer<typeof catalogComponentConfigSchema>
>;

export type CatalogWorkerSpecInput = {
  executable: string;
  env: NodeJS.ProcessEnv;
  databasePath: string;
};

/** Restarts on failure by default; the grace lets it close its database cleanly. */
export function catalogWorkerSpec(
  input: CatalogWorkerSpecInput
): readonly [typeof catalogComponent, CatalogWorkerOptions] {
  return [
    catalogComponent,
    {
      name: 'catalog',
      executable: input.executable,
      env: input.env,
      dependencies: {},
      config: { databasePath: input.databasePath },
      shutdownGraceMs: 3_000,
    },
  ];
}
