/**
 * F9 along the app's own path, with the factory on. The session is started as the chat view starts
 * it: `acp.attach` and `acp.sendPrompt` on the conversations controller, over a real database row
 * and the ACP wire contract, into a runtime that starts nothing without limits. From there the app's
 * status bridge, its reader and its answer carry the request to the phone and back. Only the agent
 * process is a fake, and its spawn is what the first test reads.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { acpApiContract } from '@emdash/core/runtimes/acp/api';
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { createTestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConversationsWireController } from '@core/features/conversations/node/wire-controller';
import {
  EscalationBridge,
  ESCALATION_BRIDGE_TICK_MS,
} from '@core/features/escalations/node/escalation-bridge';
import { createVerdictRecords } from '@core/features/escalations/node/verdict-records';
import { createWorkspaceIdentityService } from '@core/features/workspaces/node/workspace-identity-source';
import * as schema from '@core/services/app-db/node/schema';
import {
  loadPendingPermissions,
  resolvePendingPermission,
} from '@main/bootstrap/boot/ninebrains/create-factory-host';
import { createEscalationPublisher } from '@main/bootstrap/boot/ninebrains/escalation-publisher';
import { acpAgentStatusBridge } from '@main/core/acp/agent-status-bridge';
import { resetAppDbForTests, setAppDb } from '@main/db/instance';
import { makeAcpHarness } from '../../../../packages/core/src/runtimes/acp/node/acp-test-support';
import { createAcpController } from '../../../../packages/core/src/runtimes/acp/node/api/controller';
import { AcpRuntime } from '../../../../packages/core/src/runtimes/acp/node/runtime/runtime';
import { startHostWorld, type HostWorld, type Phone } from './host-world';

vi.mock('@core/primitives/app-identity/api/fork-flags', async (original) => ({
  ...(await original<object>()),
  FACTORY_ENABLED: true,
}));

const conversationId = 'conv-1';
let world: HostWorld;
let phone: Phone;
let app: Awaited<ReturnType<typeof startApp>>;

async function startApp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nb-f9-app-')));
  world.cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  // The empty gh config of an agent is written under the home directory.
  vi.stubEnv('HOME', root);
  const cwd = join(root, 'worktree');
  execFileSync('git', ['init', '-q', cwd]);

  const fixture = await openFixture('empty');
  const { db } = fixture;
  resetAppDbForTests();
  setAppDb(fixture as never);
  world.cleanups.push(async () => {
    resetAppDbForTests();
    await fixture.close();
  });
  await db
    .insert(schema.workspaces)
    .values({ id: 'w1', type: 'local', kind: 'worktree', location: 'local', path: cwd });
  await db.insert(schema.projects).values({ id: 'p1', name: 'p' });
  await db.insert(schema.tasks).values({
    id: 't1',
    projectId: 'p1',
    name: 'Fix the lid',
    status: 'in_progress',
    workspaceId: 'w1',
  });
  await db.insert(schema.conversations).values({
    id: conversationId,
    projectId: 'p1',
    taskId: 't1',
    title: 'chat',
    provider: 'claude',
    type: 'acp',
  });

  const harness = makeAcpHarness({ requireLimits: true });
  harness.agent.prompt.mockReturnValue(new Promise(() => {})); // the turn waits for the answer
  const spawn = vi.spyOn(harness.fakeHost, 'spawn');
  const runtime = new AcpRuntime(harness.deps);
  world.cleanups.push(() => runtime.dispose());
  const wire = createTestWire(acpApiContract, createAcpController(runtime));
  world.cleanups.push(() => wire.dispose());
  const runtimes = { client: async () => ok({ acp: wire.client }) } as never;

  acpAgentStatusBridge.initialize(() => () => {}, {
    runtimes,
    onLocalWorkerStateChanged: () => () => {},
    loadActiveConversationIds: async () => [],
    renameConversation: async () => {},
  });
  world.cleanups.push(() => acpAgentStatusBridge.dispose());
  await acpAgentStatusBridge.attachHost(LOCAL_HOST_REF);

  const mac = await world.desktop();
  phone = await world.pairPhone(mac);
  const bridge = new EscalationBridge({
    publisher: createEscalationPublisher(mac.client),
    rpId: mac.client.host,
    pinnedPhone: (id) => mac.pinned.get(id),
    records: createVerdictRecords(db),
    permissions: () => loadPendingPermissions(db, runtimes),
    questions: async () => [],
    resolvePermission: (id, requestId, optionId) =>
      resolvePendingPermission(runtimes, { conversationId: id, requestId, optionId }),
    clock: world.clock,
    onError: (error) => {
      throw error;
    },
  });
  world.cleanups.push(bridge.start());

  const controller = createConversationsWireController({
    db,
    logger: noopLogger,
    runtimes,
    projects: { requireAttached: () => ok({} as never) },
    workspaceIdentity: createWorkspaceIdentityService({ db }),
    sessionLaunchContexts: { resolve: async () => ok({ env: { FROM_PROJECT: 'yes' } }) },
    getProviderConfig: async () => ({ env: { GH_TOKEN: 'the-users-login' } }),
    resolveSessionGitCredentials: async () => ({
      mode: 'effective-account',
      channel: { port: 4100, nonce: 'session-nonce' },
      hosts: ['github.com'],
    }),
  } as never);

  return {
    db,
    spawn,
    wire,
    attach: () => controller.call('acp.attach', { conversationId }),
    /** The chat view's first prompt, which starts the agent. */
    async prompt() {
      const prompt = { text: 'go' };
      const input = { conversationId, promptId: crypto.randomUUID(), prompt };
      expect(await controller.call('acp.sendPrompt', input)).toMatchObject({ success: true });
      await vi.waitFor(() => expect(harness.agent.prompt).toHaveBeenCalled());
    },
    ask: () =>
      harness.client().requestPermission({
        sessionId: 'session-1',
        toolCall: {
          toolCallId: 'tool-1',
          title: 'Run a command',
          kind: 'execute',
          rawInput: { command: 'ls' },
        },
        options: [
          { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
        ],
      }),
  };
}

beforeEach(async () => {
  world = await startHostWorld();
  app = await startApp();
});
afterEach(async () => {
  await world.stop();
  vi.unstubAllEnvs();
});

const tick = () => world.advance(ESCALATION_BRIDGE_TICK_MS, ESCALATION_BRIDGE_TICK_MS);

it.each([
  ['allow-once', 'opt-allow'],
  ['deny', 'opt-deny'],
])('a chat started in the app is answered from the phone: %s', async (choiceId, optionId) => {
  expect(await app.attach()).toMatchObject({ success: true });
  await app.prompt();
  const { env } = app.spawn.mock.calls[0]![0];
  expect(env).toMatchObject({ FROM_PROJECT: 'yes', EMDASH_GIT_CREDENTIAL_NONCE: 'session-nonce' });
  expect(env.GH_TOKEN).not.toBe('the-users-login');

  const asked = app.ask();
  await vi.waitFor(async () => {
    await tick();
    expect(world.open()).toHaveLength(1);
  });
  const { id } = world.open()[0]!;
  const session = await phone.unlocked();
  const signed = await phone.sign(session, id, choiceId);
  expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });

  expect(await asked).toEqual({ outcome: { outcome: 'selected', optionId } });
  await vi.waitFor(async () => {
    await tick();
    expect(world.get(id).state).toBe('applied');
  });
});

it('a chat of an automation is refused, and starts no agent', async () => {
  const { tasks } = schema;
  await app.db.update(tasks).set({ automationRunId: 'run-1' }).where(eq(tasks.id, 't1'));
  await expect(app.attach()).rejects.toThrow(/Chat UI is off/);
  expect(app.spawn).not.toHaveBeenCalled();
});

it('the runtime refuses a session that another client starts without limits', async () => {
  const input = { conversationId: 'c2', providerId: 'claude', cwd: '/w', sessionId: null };
  const launched = await app.wire.client.launch({ ...input, model: null });
  expect(launched).toMatchObject({ success: false, error: { type: 'spawn_failed' } });
  expect(app.spawn).not.toHaveBeenCalled();
});
