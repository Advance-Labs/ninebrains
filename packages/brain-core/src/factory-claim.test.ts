import { describe, expect, it } from 'vitest';
import { Brain } from './brain/brain';
import { executeBrainRequest } from './protocol/execute';
import { InMemoryBrainStore } from './store/memory-store';
import type { Identity } from './types';

const BRAIN: Identity = { role: 'brain', brainId: 'app' };

describe('factory jobs and lane claims (K-01)', () => {
  it.each(['claude', 'codex'] as const)('a %s lane cannot claim one', (provider) => {
    const brain = new Brain({ store: new InMemoryBrainStore(), reserveSourcedJobs: true });
    brain.upsertLane(BRAIN, { id: 'l1', projectId: 'p1', provider, status: 'idle' });
    const factory = brain.createJob(BRAIN, {
      projectId: 'p1',
      title: 'from an issue',
      repo: 'o/r',
      source: {
        kind: 'manual',
        externalId: 'o/r#1',
        url: null,
        trusted: false,
        trustedLabelAt: null,
        trustedContentHash: null,
      },
    });
    const lane: Identity = { role: 'lane', laneId: 'l1', projectId: 'p1' };
    const grant = { identity: lane, projectId: 'p1', attachmentRoots: [] };

    expect(() => brain.claimJob(lane, factory.id)).toThrow();
    expect(executeBrainRequest(brain, grant, { v: 1, op: 'claim_job', args: {} })).toMatchObject({
      ok: true,
      result: { claimed: null },
    });
    expect(brain.getJob(BRAIN, factory.id).state).toBe('ready');

    const plain = brain.createJob(BRAIN, { projectId: 'p1', title: 'plain' });
    executeBrainRequest(brain, grant, { v: 1, op: 'claim_job', args: {} });
    expect(brain.getJob(BRAIN, plain.id).state).toBe('running');
  });
});
