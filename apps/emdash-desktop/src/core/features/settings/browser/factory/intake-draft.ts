/** Ninebrains: the Settings → Factory intake form as data (V-04). Main checks all of it again. */
import {
  factoryIntakeSettingsSchema,
  type FactoryIntakeSettings,
} from '@core/features/brain/api/factory-budgets';

export type RepoDraft = {
  repo: string;
  /** As typed: logins separated by commas or spaces. */
  maintainers: string;
  saved: boolean;
};

const REPO = /^[\w.-]+\/[\w.-]+$/;

export const toDraft = ({ repos, githubMaintainers }: FactoryIntakeSettings): RepoDraft[] =>
  repos.map((repo) => ({
    repo,
    maintainers: (githubMaintainers[repo] ?? []).join(', '),
    saved: true,
  }));

export function toIntakeSettings(
  rows: RepoDraft[]
): { ok: true; settings: FactoryIntakeSettings } | { ok: false; error: string } {
  const entries = rows.map((row) => ({
    repo: row.repo.trim(),
    logins: row.maintainers.split(/[\s,]+/).filter(Boolean),
    saved: row.saved,
  }));
  const repos = entries.map((entry) => entry.repo);
  if (!repos.every((repo) => REPO.test(repo))) {
    return { ok: false, error: 'Write each repository as owner/name.' };
  }
  if (new Set(repos.map((repo) => repo.toLowerCase())).size !== repos.length) {
    return { ok: false, error: 'A repository is listed twice.' };
  }
  const githubMaintainers = Object.fromEntries(
    entries
      // No entry asks main to prefill the repo admins; an empty list means "nobody".
      .filter((entry) => entry.saved || entry.logins.length > 0)
      .map((entry) => [entry.repo, entry.logins])
  );
  const parsed = factoryIntakeSettingsSchema.safeParse({ repos, githubMaintainers });
  return parsed.success
    ? { ok: true, settings: parsed.data }
    : { ok: false, error: parsed.error.issues[0]?.message ?? 'Check the settings.' };
}

/** The most the daily dollar cap allows in a month, at list price. */
export const monthlyWorstCaseUsd = (maxUsdPerDay: number): number => maxUsdPerDay * 31;
