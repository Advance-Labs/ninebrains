import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import {
  client,
  connect,
  createWireSessionHub,
  forwardController,
  memoryTransportPair,
} from '@emdash/wire/rpc';
import { observe, remote, snapshot } from '@emdash/wire/state';
import { FakeWorkerProcessSpawner } from '@emdash/wire/testing';
import { createWireWorkerHost, runWireComponentWorker } from '@emdash/wire/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogContract } from '#runtimes/catalog/api';
import { catalogComponent, catalogComponentConfigSchema } from './component';

const project = { id: 'p1', createdAt: 1, repositoryWorkspaceId: 'repo-1', name: 'Ninebrains' };

let directory: string;
let databasePath: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'catalog-component-'));
  databasePath = path.join(directory, 'catalog.db');
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** The catalog component behind a server that any number of clients can join. */
function startServer() {
  const component = catalogComponent.create({
    scope: createScope({ label: 'catalog-test' }),
    dependencies: {},
    config: { databasePath },
  });
  const hub = createWireSessionHub(forwardController(catalogContract, component.client));
  let sessions = 0;
  return {
    join() {
      const pair = memoryTransportPair();
      hub.open(++sessions, pair.right);
      const catalog = client(catalogContract, connect(pair.left));
      const records = remote(catalogContract.records, catalog.records);
      const state = records(undefined).states.snapshot;
      const scope = createScope({ label: 'catalog-client' });
      observe(state, () => {}, { scope });
      return {
        catalog,
        seen: () => snapshot(state).value,
        async leave() {
          await scope.dispose();
          await records.dispose();
          pair.disconnect();
        },
      };
    },
    async stop() {
      await hub.dispose();
      await component.dispose();
    },
  };
}

describe('catalogComponent', () => {
  it('rejects relative database paths', () => {
    expect(catalogComponentConfigSchema.safeParse({ databasePath: 'relative.db' }).success).toBe(
      false
    );
  });

  it('shows one client what another changed, and both the same data after a restart', async () => {
    let server = startServer();
    let mac = server.join();
    let windows = server.join();
    await vi.waitFor(() => expect(windows.seen()?.projects).toEqual({}));
    const hostId = windows.seen()?.hostId;

    expect((await mac.catalog.createProject(project)).success).toBe(true);
    await vi.waitFor(() => expect(windows.seen()?.projects['p1']?.name).toBe('Ninebrains'));
    expect(
      (await windows.catalog.updateProject({ id: 'p1', patch: { name: 'Renamed' } })).success
    ).toBe(true);
    await vi.waitFor(() => expect(mac.seen()?.projects['p1']?.name).toBe('Renamed'));

    await mac.leave();
    await windows.leave();
    await server.stop();
    server = startServer();
    mac = server.join();
    windows = server.join();
    try {
      for (const desktop of [mac, windows]) {
        await vi.waitFor(() =>
          expect(desktop.seen()).toMatchObject({
            hostId,
            projects: { p1: { name: 'Renamed', revision: 2 } },
          })
        );
      }
    } finally {
      await mac.leave();
      await windows.leave();
      await server.stop();
    }
  });

  it('does not start on a database it cannot read', async () => {
    writeFileSync(databasePath, 'not a database, not at all');
    const spawner = new FakeWorkerProcessSpawner();
    const host = createWireWorkerHost({
      scope: createScope({ label: 'catalog-worker-test' }),
      processSpawner: spawner,
    });
    const worker = host.create(catalogComponent, {
      executable: 'catalog-worker',
      dependencies: {},
      config: { databasePath },
      supervision: { restart: 'never' },
      shutdownGraceMs: 0,
    });
    const ready = worker.ready();
    await vi.waitFor(() => expect(spawner.processes).toHaveLength(1));
    void runWireComponentWorker(catalogComponent, {
      port: spawner.latest().childPort,
      exit: (code) => spawner.latest().emitExit({ code, signal: null }),
    });
    await expect(ready).rejects.toThrow(/exited before/);
    expect(worker.state).toMatchObject({ kind: 'failed', lastExit: { code: 1 } });
    await host.dispose();
  });
});
