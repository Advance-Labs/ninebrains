import type { Job } from '@ninebrains/brain-core';
import { describe, expect, it } from 'vitest';
import { fakeClassify } from './classify';
import { landingRepoStatusSchema } from './contract';
import { createFakeBaseCiStatus, createFakeJobWorktreeProvisioner } from './ports';

describe('landing contracts and fakes', () => {
  it('round-trips a repo status with and without the ruleset field', () => {
    for (const status of [
      { repo: 'o/r', builderCredentialPresent: true },
      { repo: 'o/r', builderCredentialPresent: false, rulesetFound: false },
    ]) {
      expect(landingRepoStatusSchema.parse(JSON.parse(JSON.stringify(status)))).toEqual(status);
    }
  });

  it('fake classify returns human_only', () => {
    expect(
      fakeClassify([], { lowAllowPatterns: [], humanOnlyPatterns: [], protectedPatterns: [] })
    ).toBe('human_only');
  });

  it('fake ports track worktrees and default to unknown CI', async () => {
    const provisioner = createFakeJobWorktreeProvisioner();
    const result = await provisioner.provision({ id: 'j1' } as Job);
    expect(result).toMatchObject({ success: true, data: { branch: 'factory/j1' } });
    expect(provisioner.live.has('j1')).toBe(true);
    await provisioner.reap('j1');
    expect(provisioner.live.has('j1')).toBe(false);

    const ci = createFakeBaseCiStatus({ 'o/r#main': 'red' });
    expect(ci.get('o/r', 'main')).toBe('red');
    expect(ci.get('o/r', 'dev')).toBe('unknown');
  });
});
