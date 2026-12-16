import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorkspaceServerRuntimeHost } from './workspace-workers';

type Spawned = [
  { id: string; configSchema: { parse(config: unknown): unknown } },
  { config: unknown },
];

const spawned = vi.hoisted(() => [] as unknown[][]);

vi.mock('@emdash/wire/worker', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createWireWorkerHost: () => ({
    spawn: async (...worker: unknown[]) => {
      spawned.push(worker);
      return { get: async () => ({ success: false }) };
    },
  }),
}));

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it('keeps terminals running when nobody is watching them', async () => {
  root = await mkdtemp(join(tmpdir(), 'nb-workers-'));
  const scope = createScope({ label: 'test' });
  await createWorkspaceServerRuntimeHost({
    scope,
    socketPath: join(root, 'run', 'workspace.sock'),
    shellEnv: { env: {}, current: async () => ({}), refresh: async () => ({}) } as never,
  });
  await scope.dispose();

  const [component, options] = (spawned as Spawned[]).find(([{ id }]) => id === 'terminals') ?? [];
  // Parsed, because the worker sees only what its schema lets through.
  expect(component?.configSchema.parse(options?.config)).toMatchObject({
    lifecycle: { terminal: { kind: 'always' } },
  });
});
