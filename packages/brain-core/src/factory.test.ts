import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, isTerminal, type FactoryRequeue } from './state-machine';
import {
  JOB_STATES,
  jobFactoryFieldsSchema,
  landingStates,
  mergedUnchanged,
  requeueReasons,
  type Job,
  type JobFactoryFields,
  type JobLanding,
} from './types';

const landing: JobLanding = {
  state: 'ci_pending',
  tier: 'standard',
  repo: 'o/r',
  branch: 'factory/j1',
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

describe('factory job fields', () => {
  it('round-trips every field', () => {
    const fields: JobFactoryFields = {
      requeueReason: 'ci_red',
      priority: 0,
      source: {
        kind: 'github-issue',
        externalId: 'o/r#1',
        url: null,
        trusted: false,
        trustedLabelAt: null,
        trustedContentHash: null,
      },
      repo: 'o/r',
      baseBranch: 'main',
      landing,
    };
    expect(jobFactoryFieldsSchema.parse(JSON.parse(JSON.stringify(fields)))).toEqual(fields);
  });

  it('parses a row written before the fields existed', () => {
    const old: Job = {
      id: 'j1',
      projectId: 'p1',
      title: 't',
      body: '',
      state: 'done',
      laneId: null,
      attempts: 0,
      gateSpec: null,
      hints: {},
      result: null,
      reason: null,
      createdBy: { kind: 'brain', id: 'main' },
      planId: null,
      planNodeId: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(jobFactoryFieldsSchema.parse(old)).toEqual({});
  });

  it('counts a landing as merged unchanged only when landed with a matching tree', () => {
    expect(mergedUnchanged({ ...landing, state: 'landed', mergedTreeMatches: true })).toBe(true);
    expect(mergedUnchanged({ ...landing, state: 'landed', mergedTreeMatches: null })).toBe(false);
    expect(mergedUnchanged({ ...landing, mergedTreeMatches: true })).toBe(false);
  });
});

describe('factory transitions', () => {
  it('allows done -> ready only for an open landing with ci_red or regate', () => {
    for (const landingState of [undefined, ...landingStates]) {
      for (const requeueReason of [undefined, null, ...requeueReasons]) {
        const expected =
          landingState !== undefined &&
          landingState !== 'landed' &&
          landingState !== 'closed' &&
          (requeueReason === 'ci_red' || requeueReason === 'regate');
        const factory: FactoryRequeue = { landingState, requeueReason };
        expect(canTransition('done', 'ready', factory)).toBe(expected);
      }
    }
    expect(() => assertTransition('j', 'done', 'ready')).toThrow();
    expect(() =>
      assertTransition('j', 'done', 'ready', { landingState: 'landed', requeueReason: 'ci_red' })
    ).toThrow();
    expect(isTerminal('done')).toBe(true);
  });

  it('takes an interrupted job back to ready over existing edges', () => {
    for (const from of ['claimed', 'running', 'verifying'] as const) {
      expect(canTransition(from, 'failed')).toBe(true);
    }
    expect(canTransition('failed', 'ready')).toBe(true);
  });

  it('changes no other transition', () => {
    const factory: FactoryRequeue = { landingState: 'pr_open', requeueReason: 'regate' };
    for (const from of JOB_STATES) {
      for (const to of JOB_STATES) {
        if (from === 'done' && to === 'ready') continue;
        expect(canTransition(from, to, factory)).toBe(canTransition(from, to));
      }
    }
  });
});
