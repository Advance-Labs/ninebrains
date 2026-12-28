import { createScope } from '@emdash/shared/concurrency';
import { Brain, InMemoryBrainStore } from '@ninebrains/brain-core';
import { openFixture } from '@tooling/utils/db';
import { afterEach, expect, it, vi } from 'vitest';
import type { FactoryIntakeSettings } from '@core/features/brain/api/factory-budgets';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { projects } from '@core/services/app-db/node/schema';
import { log } from '@main/lib/logger';
import { createIntake } from './create-intake';

vi.mock('@main/host/presence', () => ({ confirmPresence: async () => true }));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

it('does not sync while the stored factory Pause is on, also right after a restart', async () => {
  const fixture = await openFixture('empty');
  cleanup.push(() => fixture.close());
  await fixture.db.insert(projects).values({ id: 'p1', name: 'p' });
  await new AppDbKeyValueStore<{ settings: FactoryIntakeSettings }>(
    fixture.db,
    'factory-intake',
    log
  ).setOrThrow('settings', { repos: ['acme/widgets'], githubMaintainers: {} });
  const scope = createScope({ label: 'test' });
  cleanup.push(() => scope.dispose());

  const stored = { paused: true, at: 1, reason: null, source: 'user' as const };
  const startFactory = vi.fn();
  // Reached by every sync that is not paused, before any GitHub request.
  const resolveProjectRepositoryUrls = vi.fn(async () => []);
  const intake = createIntake({
    db: fixture.db,
    scope,
    ninebrains: {
      brain: {
        brain: new Brain({ store: new InMemoryBrainStore() }),
        dispatcher: { state: { paused: false, stopLatched: false } },
      } as unknown as Parameters<typeof createIntake>[0]['ninebrains']['brain'],
      factoryGate: { load: async () => stored, pause: vi.fn() },
      startFactory,
    },
    github: { listAccounts: async () => [], getToken: vi.fn() },
    resolveProjectRepositoryUrls,
  });

  expect(startFactory).toHaveBeenCalledWith(intake, expect.any(Function));
  await intake.sync();
  expect(resolveProjectRepositoryUrls).not.toHaveBeenCalled();

  stored.paused = false;
  await intake.sync();
  expect(resolveProjectRepositoryUrls).toHaveBeenCalledWith('p1');
});
