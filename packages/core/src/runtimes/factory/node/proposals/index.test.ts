import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from '@emdash/shared/testing';
import { expect, it } from 'vitest';
import type { Proposal } from '../../api/events';
import { createProposals } from './index';

it('keeps proposals across a restart and never reopens a settled one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nbp-'));
  const make = () => createProposals({ clock: createManualClock(0), config: { stateDir: dir } });
  const proposal: Proposal = {
    id: 'p1',
    eventId: 'e1',
    url: null,
    jobSource: { kind: 'monitor', externalId: 'e1' },
    title: 't',
    body: 'b',
    state: 'open',
    createdAt: 1,
  };
  try {
    const first = make();
    first.add(proposal);
    expect(first.settle('p1', 'consumed')).toMatchObject({ data: { state: 'consumed' } });
    first.dispose();
    const second = make();
    second.add(proposal);
    expect(second.list()).toEqual([{ ...proposal, state: 'consumed' }]);
    expect(second.settle('p1', 'consumed').success).toBe(true);
    expect(second.settle('p1', 'dismissed')).toMatchObject({ error: { type: 'not_settleable' } });
    expect(second.settle('p2', 'consumed')).toMatchObject({ error: { type: 'not_found' } });
    second.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
