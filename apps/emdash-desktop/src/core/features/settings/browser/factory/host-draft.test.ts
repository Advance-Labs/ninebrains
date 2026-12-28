import type { MonitorConfig } from '@emdash/core/runtimes/factory/api';
import { expect, it } from 'vitest';
import { toMonitorConfig, toMonitorDraft } from './host-draft';

const stored: MonitorConfig = {
  github: { orgs: ['o'], user: 'ann', sendAllowed: true },
  linear: null,
  slack: { channels: ['C1', 'C2'], dmsAndMentionsOnly: false, sendAllowed: false },
  rules: { ci_failed: 'ignore' },
};

it('gives back an untouched config, with the fields the form does not show', () => {
  expect(toMonitorConfig(toMonitorDraft(stored), stored)).toEqual(stored);
});

it('turns a source on without sending, and off to nothing', () => {
  const draft = toMonitorDraft(stored);
  const next = toMonitorConfig(
    {
      ...draft,
      github: { ...draft.github, on: false },
      linear: { ...draft.linear, on: true, list: 'ADV,  OPS', user: ' Ann ' },
    },
    stored
  );
  expect(next.github).toBeNull();
  expect(next.linear).toEqual({ teams: ['ADV', 'OPS'], user: 'Ann', sendAllowed: false });
});
