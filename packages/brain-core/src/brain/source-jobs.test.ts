import { describe, expect, it } from 'vitest';
import { BRAIN, LANE_A, STORES, finish, makeBrain } from '../../test/helpers';
import type { JobLanding, JobSource } from '../types';

const untrusted: JobSource = {
  kind: 'github-issue',
  externalId: 'o/r#1',
  url: null,
  trusted: false,
  trustedLabelAt: null,
  trustedContentHash: null,
};
const trusted: JobSource = {
  ...untrusted,
  trusted: true,
  trustedLabelAt: 5,
  trustedContentHash: 'h',
};
const landing: JobLanding = {
  state: 'ci_pending',
  tier: 'standard',
  repo: 'o/r',
  branch: 'factory/j',
  baseBranch: 'main',
  prNumber: 1,
  prHeadSha: 'a',
  ci: 'red',
  mergeable: null,
  lastFactoryPushSha: 'a',
  baseSyncSha: null,
  mergedSha: null,
  mergedHeadSha: null,
  mergedTreeMatches: null,
  mergedBy: null,
  mergedAt: null,
  reason: null,
  updatedAt: 1,
};

describe.each(STORES)('source jobs (%s)', (_name, createStore) => {
  const setup = () => {
    const brain = makeBrain(createStore());
    const create = (source: JobSource) =>
      brain.createJob(BRAIN, { projectId: 'p1', title: 't', source });
    return { brain, create };
  };

  it('never makes an untrusted source job ready, whatever path settles it', () => {
    const { brain, create } = setup();
    const job = create(untrusted);
    expect(job.state).toBe('proposed');
    brain.blockJob(BRAIN, job.id, 'x');
    expect(brain.requeueJob(BRAIN, job.id).state).toBe('proposed');
  });

  it('promotes on trust and demotes on lost trust', () => {
    const { brain, create } = setup();
    const job = create(untrusted);
    expect(brain.updateSourceJob(BRAIN, job.id, { source: trusted }).state).toBe('ready');
    const demoted = brain.updateSourceJob(BRAIN, job.id, {
      source: untrusted,
      title: 'new',
      reason: 'spec changed after approval',
    });
    expect(demoted).toMatchObject({ state: 'proposed', title: 'new' });
  });

  it('keeps a requeued done job proposed when its source lost trust', () => {
    const { brain, create } = setup();
    const job = create(trusted);
    finish(brain, LANE_A, job.id);
    brain.updateLanding(BRAIN, job.id, landing);
    brain.updateSourceJob(BRAIN, job.id, { source: untrusted });
    expect(brain.requeueFactoryJob(BRAIN, job.id, 'ci_red').state).toBe('proposed');
  });

  it('archives only unstarted jobs, and only for the brain', () => {
    const { brain, create } = setup();
    const job = create(trusted);
    expect(() => brain.archiveJob(LANE_A, job.id)).toThrow(/brain/);
    expect(() => brain.updateSourceJob(LANE_A, job.id, { source: trusted })).toThrow(/brain/);
    expect(brain.archiveJob(BRAIN, job.id).archivedAt).not.toBeNull();
    expect(create(trusted).id).not.toBe(job.id);
    const held = create({ ...trusted, externalId: 'o/r#2' });
    finish(brain, LANE_A, held.id);
    expect(() => brain.archiveJob(BRAIN, held.id)).toThrow();
  });
});
