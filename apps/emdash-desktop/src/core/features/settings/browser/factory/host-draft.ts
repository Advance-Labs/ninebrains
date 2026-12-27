/** Ninebrains: what the host watches, as the Settings → Factory form edits it (V-05). */
import { monitorConfigSchema, type MonitorConfig } from '@emdash/core/runtimes/factory/api';

export const SOURCES = [
  { name: 'github', label: 'GitHub', listLabel: 'organizations' },
  { name: 'linear', label: 'Linear', listLabel: 'team keys' },
  { name: 'slack', label: 'Slack', listLabel: 'channel ids' },
] as const;
export type SourceName = (typeof SOURCES)[number]['name'];

/** Text fields are as typed. */
export type SourceDraft = { on: boolean; list: string; user: string; sendAllowed: boolean };
export type MonitorDraft = Record<SourceName, SourceDraft>;

export function toMonitorDraft({ github, linear, slack }: MonitorConfig): MonitorDraft {
  const draft = (
    source: { user?: string | null; sendAllowed: boolean } | null,
    list: string[] = []
  ): SourceDraft => ({
    on: source !== null,
    list: list.join(', '),
    user: source?.user ?? '',
    sendAllowed: source?.sendAllowed ?? false,
  });
  return {
    github: draft(github, github?.orgs),
    linear: draft(linear, linear?.teams),
    slack: draft(slack, slack?.channels),
  };
}

/** Keeps what the form does not show (rules, `dmsAndMentionsOnly`) as the host has it. */
export function toMonitorConfig(draft: MonitorDraft, stored: MonitorConfig): MonitorConfig {
  const fields = ({ list, user, sendAllowed }: SourceDraft) => ({
    items: list.split(/[\s,]+/).filter(Boolean),
    user: user.trim() || undefined,
    sendAllowed,
  });
  const github = fields(draft.github);
  const linear = fields(draft.linear);
  const slack = fields(draft.slack);
  return monitorConfigSchema.parse({
    ...stored,
    github: draft.github.on
      ? { orgs: github.items, user: github.user ?? null, sendAllowed: github.sendAllowed }
      : null,
    linear: draft.linear.on
      ? { teams: linear.items, user: linear.user, sendAllowed: linear.sendAllowed }
      : null,
    slack: draft.slack.on
      ? {
          ...stored.slack,
          channels: slack.items,
          user: slack.user,
          sendAllowed: slack.sendAllowed,
        }
      : null,
  });
}
