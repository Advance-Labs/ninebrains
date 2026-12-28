/** The monitor's deterministic rules (P-04). Pure. What no rule matches is ignored; no rule pushes. */
import type { FactoryEvent } from '../../api/events';
import type { MonitorConfig, MonitorRule } from '../../api/monitor';
import { FACTORY_PR_AUTHOR } from './github';

export interface Match {
  rule: MonitorRule;
  action: 'digest' | 'triage';
  pinned: boolean;
}

const RULES: Partial<Record<FactoryEvent['kind'], Match['action']>> = {
  review_requested: 'digest',
  mention: 'triage',
  dm: 'triage',
  assigned: 'digest',
  ci_failed: 'digest',
  pr_stale: 'digest',
};

const LABELS: Record<MonitorRule, string> = {
  review_requested: 'Review requested',
  mention: 'Mention',
  dm: 'Direct message',
  assigned: 'Assigned to you',
  ci_failed: 'CI is red on the default branch',
  pr_stale: 'No activity for 48 hours',
};

export function matchRule(event: FactoryEvent, config: MonitorConfig): Match | null {
  const rule = event.kind as MonitorRule;
  const action = config.rules?.[rule] ?? RULES[event.kind];
  if (!action || action === 'ignore' || isBotOrSelf(event, config)) return null;
  return { rule, action, pinned: rule === 'review_requested' };
}

/** Factory PRs and our own Slack and Linear posts are already dropped by the sources. */
function isBotOrSelf({ source, actor }: FactoryEvent, config: MonitorConfig): boolean {
  if (actor === null) return false; // CI and staleness: nobody did them
  const user = config[source]?.user ?? (source === 'linear' ? config.github?.user : null);
  return (
    actor.toLowerCase() === user?.toLowerCase() ||
    (source === 'github' && (actor === FACTORY_PR_AUTHOR || actor.endsWith('[bot]')))
  );
}

/** The digest line an event folds into: its PR, issue or thread, as a draft's `dedupeKey` names it. */
export function subjectOf({ kind, source, container, thread }: FactoryEvent): string {
  if (kind === 'ci_failed') return `ci:${container}`;
  // Slack gives every message its own thread; a DM is one conversation.
  if (kind === 'dm' || thread === null) return `thread:${source}:${container}`;
  return `thread:${source}:${container}:${thread}`;
}

/** Host-written: only the names of the repo, team or channel come from outside. */
export function titleOf({ kind, source, container, thread }: FactoryEvent): string {
  const where = source === 'github' && thread !== null ? `${container}#${thread}` : container;
  const what = LABELS[kind as MonitorRule] ?? 'Event';
  return `${what}: ${source === 'github' ? '' : `${source} `}${where}`.slice(0, 120);
}
