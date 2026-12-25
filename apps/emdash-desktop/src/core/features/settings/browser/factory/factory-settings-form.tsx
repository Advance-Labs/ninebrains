/** Ninebrains: Settings → Factory (V-04). First run shows only intake; the caps sit in Advanced. */
import { SettingsSection } from '@emdash/ui/react/patterns';
import { Button, Collapsible, Input, Switch } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type {
  FactoryBudgets,
  FactoryIntakeSettings,
} from '@core/features/brain/api/factory-budgets';
import { SettingRow } from '../components/SettingRow';
import { monthlyWorstCaseUsd, toDraft, toIntakeSettings, type RepoDraft } from './intake-draft';

export type FactorySettingsFormProps = {
  intake: FactoryIntakeSettings;
  budgets: FactoryBudgets;
  /** Main asks for presence. Resolves what it stored, or null when nothing was saved. */
  onSave: (settings: FactoryIntakeSettings) => Promise<FactoryIntakeSettings | null>;
  onBudgets: (change: Partial<FactoryBudgets>) => void;
};

const CAPS = [
  { field: 'maxConcurrentFactoryJobs', label: 'Jobs at once', step: 1 },
  { field: 'maxOpenFactoryPrs', label: 'Open factory pull requests', step: 1 },
  { field: 'maxUsdPerDay', label: 'Dollars per day (list price)', step: 0.01 },
] as const;

export function FactorySettingsForm(props: FactorySettingsFormProps) {
  const { intake, budgets, onBudgets } = props;
  const [rows, setRows] = useState<RepoDraft[]>(() => toDraft(intake));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const edit = (next: RepoDraft[]) => {
    setRows(next);
    setDirty(true);
    setError(null);
  };
  const patch = (index: number, change: Partial<RepoDraft>) =>
    edit(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));

  const save = async () => {
    const result = toIntakeSettings(rows);
    if (!result.ok) return setError(result.error);
    setSaving(true);
    const stored = await props.onSave(result.settings);
    setSaving(false);
    if (!stored) return;
    setRows(toDraft(stored));
    setDirty(false);
  };

  return (
    <>
      <SettingsSection title="Repositories and GitHub maintainers">
        <p className="text-sm text-foreground-muted">
          A listed maintainer counts only while GitHub reports them as a repo admin. Leave the
          maintainers of a new repository blank to fill in its admins when you save.
        </p>
        <p className="text-sm text-foreground-muted">
          Linear issues arrive as proposals once the host monitor runs.
        </p>
        {rows.map((row, index) => (
          // Rows have no identity of their own, and every field is controlled.
          <div key={index} className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={`Repository ${index + 1}`}
              placeholder="owner/name"
              className="flex-1 basis-40"
              value={row.repo}
              // Renaming a saved repository makes it new, so main prefills it.
              onChange={(event) => patch(index, { repo: event.target.value, saved: false })}
            />
            <Input
              aria-label={`Maintainers for repository ${index + 1}`}
              placeholder="GitHub logins"
              className="flex-1 basis-40"
              value={row.maintainers}
              onChange={(event) => patch(index, { maintainers: event.target.value })}
            />
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Remove repository ${index + 1}`}
              onClick={() => edit(rows.filter((_, i) => i !== index))}
            >
              Remove
            </Button>
          </div>
        ))}
        {error && <p className="text-sm text-foreground-error">{error}</p>}
        <p className="text-sm text-foreground-muted">
          At ${budgets.maxUsdPerDay} a day, factory jobs can use up to $
          {monthlyWorstCaseUsd(budgets.maxUsdPerDay).toLocaleString('en-US')} a month at list price.
          A job that is already running can finish past the cap.
        </p>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => edit([...rows, { repo: '', maintainers: '', saved: false }])}
          >
            Add repository
          </Button>
          <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </SettingsSection>
      <Collapsible.Root>
        <Collapsible.Trigger>Advanced</Collapsible.Trigger>
        <Collapsible.Panel>
          <SettingsSection>
            {CAPS.map(({ field, label, step }) => (
              <SettingRow
                key={field}
                title={label}
                control={
                  <Input
                    type="number"
                    min={0}
                    step={step}
                    aria-label={label}
                    className="w-24"
                    // Saved on blur, so a half-typed number is never a cap.
                    key={budgets[field]}
                    defaultValue={budgets[field]}
                    onBlur={(event) => {
                      const next = event.target.valueAsNumber;
                      const valid = next >= 0 && (step !== 1 || Number.isInteger(next));
                      if (!valid) event.target.value = String(budgets[field]);
                      else if (next !== budgets[field]) onBudgets({ [field]: next });
                    }}
                  />
                }
              />
            ))}
            <SettingRow
              title="Tell me when an attended session waits for input"
              description="Sent to your phone once it is paired. Never for a finished turn."
              control={
                <Switch
                  aria-label="Tell me when an attended session waits for input"
                  checked={budgets.notifyAttendedAwaitingInput}
                  onCheckedChange={(checked) => onBudgets({ notifyAttendedAwaitingInput: checked })}
                />
              }
            />
          </SettingsSection>
        </Collapsible.Panel>
      </Collapsible.Root>
    </>
  );
}
