/**
 * Desktop wiring for intake (features/intake): GitHub issues (J-03), and the factory host's Pause
 * and proposals (J-05). `FACTORY_ENABLED` only.
 */
import type { Scope } from '@emdash/shared/concurrency';
import { isNull } from 'drizzle-orm';
import type { FactoryIntakeSettings } from '@core/features/brain/api/factory-budgets';
import { USER_IDENTITY } from '@core/features/brain/node/brain-service';
import type { FactoryBudgetGate } from '@core/features/brain/node/budgets';
import { HostPause, type HostConnection } from '@core/features/intake/node/host-pause';
import { HostProposals } from '@core/features/intake/node/host-proposals';
import { IntakeService, type IntakeDependencies } from '@core/features/intake/node/intake-service';
import {
  createFactoryIssueReader,
  type FactoryIssueReaderDependencies,
} from '@core/features/issues/api/node/factory-issue-reader';
import {
  PresenceRefusedError,
  type FactoryClient,
} from '@core/features/machines/node/factory-identity/client';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { projects } from '@core/services/app-db/node/schema';
import { confirmPresence } from '@main/host/presence';
import { log } from '@main/lib/logger';
import type { NinebrainsServices } from './create-ninebrains-services';

/** A refusal is an answer here, not an error. */
const hostConnection = (client: FactoryClient): HostConnection => ({
  api: client.api,
  confirm: async (reason) => {
    try {
      return await client.withPresence(reason, async (api) => ({ api }));
    } catch (error) {
      if (error instanceof PresenceRefusedError) return null;
      throw error;
    }
  },
  onConnected: (listener) => client.onConnected(listener),
});

export function createIntake(deps: {
  db: AppDb;
  scope: Scope;
  ninebrains: Pick<NinebrainsServices, 'brain'> & {
    /** J-02's persisted Pause. */
    factoryGate?: Pick<FactoryBudgetGate, 'load' | 'pause'>;
    /** Lets factory jobs start once this intake has read their issues. */
    startFactory?(intake: IntakeService, hostPause?: HostPause): void;
  };
  github: FactoryIssueReaderDependencies;
  resolveProjectRepositoryUrls(projectId: string): Promise<string[]>;
  /** The desktop's one factory client; undefined without a factory host. */
  factoryClient?: FactoryClient;
}): IntakeService {
  const store = new AppDbKeyValueStore<{ settings: FactoryIntakeSettings }>(
    deps.db,
    'factory-intake',
    log
  );
  const settings: IntakeDependencies['settings'] = {
    get: async () => (await store.get('settings')) ?? { repos: [], githubMaintainers: {} },
    set: (next) => store.setOrThrow('settings', next),
  };
  const projectForRepo: IntakeDependencies['projectForRepo'] = async (repo) => {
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
  };
  const { brain } = deps.ninebrains.brain;
  const identity = USER_IDENTITY;
  const host = deps.factoryClient && hostConnection(deps.factoryClient);
  const service = new IntakeService({
    brain,
    identity,
    enabled: true,
    pause: async () => {
      // The stored record, read on every sync: the first one after a restart sees it too.
      const stored = await deps.ninebrains.factoryGate?.load();
      const { paused, stopLatched } = deps.ninebrains.brain.dispatcher.state;
      return { paused: paused || stopLatched || !!stored?.paused, at: stored?.at ?? null };
    },
    settings,
    github: createFactoryIssueReader(deps.github),
    projectForRepo,
    confirmPresence,
    hostProposals:
      host &&
      new HostProposals({
        host,
        brain,
        identity,
        repos: async () => (await settings.get()).repos,
        projectForRepo,
        log,
      }),
    log,
  });
  const gate = deps.ninebrains.factoryGate;
  const hostPause =
    host && gate
      ? new HostPause({
          host,
          gate,
          onError: (error) => log.warn('factory host Pause failed', { error: String(error) }),
        })
      : undefined;
  deps.ninebrains.startFactory?.(service, hostPause);
  if (hostPause) deps.scope.add(hostPause.start());
  deps.scope.add(service.start());
  return service;
}
