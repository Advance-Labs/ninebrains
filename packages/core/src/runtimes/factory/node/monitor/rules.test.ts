import { describe, expect, it } from 'vitest';
import type { FactoryEvent } from '../../api/events';
import type { MonitorConfig } from '../../api/monitor';
import { matchRule, subjectOf } from './rules';

const config: MonitorConfig = {
  github: { orgs: ['o'], user: 'lucas', sendAllowed: false },
  linear: { teams: ['ADV'], user: 'Lucas K', sendAllowed: false },
  slack: { channels: ['C1'], dmsAndMentionsOnly: true, user: 'U1', sendAllowed: false },
};
const event = (over: Partial<FactoryEvent>): FactoryEvent => ({
  id: 'e',
  source: 'github',
  kind: 'comment',
  externalId: 'x',
  url: null,
  actor: 'ann',
  container: 'o/r',
  thread: '12',
  untrustedText: '',
  occurredAt: 1,
  ...over,
});
const action = (over: Partial<FactoryEvent>, c = config) => matchRule(event(over), c)?.action;

describe('matchRule', () => {
  it.each([
    ['review_requested', 'digest'],
    ['assigned', 'digest'],
    ['pr_stale', 'digest'],
    ['ci_failed', 'digest'],
    ['mention', 'triage'],
    ['dm', 'triage'],
  ] as const)('%s goes to %s', (kind, expected) => {
    expect(action({ kind })).toBe(expected);
  });

  it.each([
    'comment',
    'pr_opened',
    'pr_updated',
    'issue_opened',
    'issue_updated',
    'message',
  ] as const)('ignores %s: no rule matches it', (kind) => {
    expect(matchRule(event({ kind }), config)).toBeNull();
  });

  it('pins only a requested review', () => {
    expect(matchRule(event({ kind: 'review_requested' }), config)?.pinned).toBe(true);
    expect(matchRule(event({ kind: 'assigned' }), config)?.pinned).toBe(false);
  });

  it.each([
    { actor: 'dependabot[bot]' },
    { actor: 'nb-bot' },
    { actor: 'Lucas' },
    { source: 'linear', container: 'ADV', actor: 'Lucas K' },
    { source: 'slack', container: 'C1', actor: 'U1' },
  ] as const)('ignores bots, the builder and the user: %o', (over) => {
    expect(matchRule(event({ kind: 'mention', ...over }), config)).toBeNull();
  });

  it('knows the Linear user by the GitHub name when no other is set', () => {
    const c = { ...config, linear: { teams: ['ADV'], sendAllowed: false } };
    expect(action({ kind: 'mention', source: 'linear', actor: 'lucas' }, c)).toBeUndefined();
  });

  it('lets the config change or silence a rule', () => {
    const c: MonitorConfig = { ...config, rules: { mention: 'digest', ci_failed: 'ignore' } };
    expect(action({ kind: 'mention' }, c)).toBe('digest');
    expect(action({ kind: 'ci_failed', actor: null }, c)).toBeUndefined();
    expect(action({ kind: 'dm' }, c)).toBe('triage');
  });
});

describe('subjectOf', () => {
  it('is the PR, issue or thread; a DM is one conversation and a red branch one line', () => {
    expect(subjectOf(event({}))).toBe('thread:github:o/r:12');
    const dm = { source: 'slack', container: 'D1' } as const;
    expect(subjectOf(event({ ...dm, kind: 'dm', thread: '1.0' }))).toBe('thread:slack:D1');
    expect(subjectOf(event({ ...dm, kind: 'mention', thread: '1.0' }))).toBe('thread:slack:D1:1.0');
    expect(subjectOf(event({ kind: 'ci_failed', thread: null }))).toBe('ci:o/r');
  });
});
