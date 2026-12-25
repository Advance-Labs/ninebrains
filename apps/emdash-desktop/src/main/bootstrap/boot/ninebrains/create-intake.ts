/** Desktop wiring for GitHub issue intake (features/intake, J-03). `FACTORY_ENABLED` only. */
import type { Scope } from '@emdash/shared/concurrency';
import { isNull } from 'drizzle-orm';
import type { FactoryIntakeSettings } from '@core/features/brain/api/factory-budgets';
import { USER_IDENTITY } from '@core/features/brain/node/brain-service';
import { IntakeService } from '@core/features/intake/node/intake-service';
import {
  createFactoryIssueReader,
  type FactoryIssueReaderDependencies,
} from '@core/features/issues/api/node/factory-issue-reader';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { projects } from '@core/services/app-db/node/schema';
import { confirmPresence } from '@main/host/presence';
import { log } from '@main/lib/logger';
import type { NinebrainsServices } from './create-ninebrains-services';

export function createIntake(deps: {
  db: AppDb;
  scope: Scope;
  ninebrains: Pick<NinebrainsServices, 'brain'> & {
    /** J-02's persisted Pause. */
    factoryGate?: { paused(): Promise<boolean> };
  };
  github: FactoryIssueReaderDependencies;
  resolveProjectRepositoryUrls(projectId: string): Promise<string[]>;
}): IntakeService {
  const store = new AppDbKeyValueStore<{ settings: FactoryIntakeSettings }>(
    deps.db,
    'factory-intake',
    log
  );
  const service = new IntakeService({
    brain: deps.ninebrains.brain.brain,
    identity: USER_IDENTITY,
    enabled: true,
    paused: async () => {
      const { paused, stopLatched } = deps.ninebrains.brain.dispatcher.state;
      // The stored record, read on every sync: the first one after a restart sees it too.
      return paused || stopLatched || ((await deps.ninebrains.factoryGate?.paused()) ?? false);
    },
    settings: {
      get: async () => (await store.get('settings')) ?? { repos: [], githubMaintainers: {} },
      set: (settings) => store.setOrThrow('settings', settings),
    },
    github: createFactoryIssueReader(deps.github),
    projectForRepo: async (repo) => {
      const url = `https://github.com/${repo}`;
      const rows = await deps.db
        .select({ id: projects.id, baseRef: projects.baseRef })
        .from(projects)
        .where(isNull(projects.deletedAt));
      for (const { id, baseRef } of rows) {
        const urls = await deps.resolveProjectRepositoryUrls(id);
        if (urls.some((candidate) => candidate.toLowerCase() === url)) return { id, baseRef };
      }
      return null;
    },
    confirmPresence,
    log,
  });
  deps.scope.add(service.start());
  return service;
}
