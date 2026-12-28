/** Ninebrains: Settings → Factory, the factory host's limits and what it watches (V-05). */
import type { HostCaps, MonitorConfig, SendIdentity } from '@emdash/core/runtimes/factory/api';
import { SettingsSection } from '@emdash/ui/react/patterns';
import { Button, Input, Switch } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type { HostSettings } from '@core/features/mission-control/api/contract';
import { SettingRow } from '../components/SettingRow';
import {
  SOURCES,
  toMonitorConfig,
  toMonitorDraft,
  type SourceDraft,
  type SourceName,
} from './host-draft';

export type HostSettingsFormProps = {
  settings: HostSettings;
  /** Main asks for presence. Resolves false when nothing was saved. */
  onSaveCaps: (caps: HostCaps) => Promise<boolean>;
  onSaveMonitor: (config: MonitorConfig) => Promise<boolean>;
};

const DEFAULT_QUIET = { start: '21:45', end: '08:00' };

/** Saves with one question, and keeps the edits when it is refused. */
function useSave<T>(save: (value: T) => Promise<boolean>) {
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  return {
    disabled: !dirty || saving,
    edited: () => setDirty(true),
    save: async (value: T) => {
      setSaving(true);
      const saved = await save(value).catch(() => false);
      setSaving(false);
      if (saved) setDirty(false);
    },
  };
}

function CapsForm({
  caps: stored,
  onSave,
}: {
  caps: HostCaps;
  onSave: HostSettingsFormProps['onSaveCaps'];
}) {
  const [caps, setCaps] = useState(stored);
  const [pushes, setPushes] = useState(String(stored.maxPushesPerDay));
  const form = useSave(onSave);
  const edit = (change: Partial<HostCaps>) => {
    setCaps({ ...caps, ...change });
    form.edited();
  };
  const { quietHours } = caps;
  const maxPushesPerDay = pushes.trim() === '' ? NaN : Number(pushes);
  const valid =
    Number.isInteger(maxPushesPerDay) &&
    maxPushesPerDay >= 0 &&
    (!quietHours || (quietHours.start !== '' && quietHours.end !== ''));

  return (
    <SettingsSection title="Phone notifications">
      <SettingRow
        title="Quiet hours"
        description="Toronto time. Nothing is pushed in between."
        control={
          <div className="flex flex-wrap items-center gap-2">
            {quietHours &&
              (['start', 'end'] as const).map((edge) => (
                <Input
                  key={edge}
                  type="time"
                  aria-label={`Quiet hours ${edge}`}
                  className="w-28"
                  value={quietHours[edge]}
                  onChange={(event) =>
                    edit({ quietHours: { ...quietHours, [edge]: event.target.value } })
                  }
                />
              ))}
            <Switch
              aria-label="Quiet hours"
              checked={quietHours !== null}
              onCheckedChange={(on) => edit({ quietHours: on ? DEFAULT_QUIET : null })}
            />
          </div>
        }
      />
      <SettingRow
        title="Pushes per day"
        control={
          <Input
            type="number"
            min={0}
            step={1}
            aria-label="Pushes per day"
            className="w-24"
            value={pushes}
            onChange={(event) => {
              setPushes(event.target.value);
              form.edited();
            }}
          />
        }
      />
      <SettingRow
        title="Tell me when the digest is ready"
        description="One push when quiet hours end."
        control={
          <Switch
            aria-label="Tell me when the digest is ready"
            checked={caps.digestPushAtQuietEnd}
            onCheckedChange={(digestPushAtQuietEnd) => edit({ digestPushAtQuietEnd })}
          />
        }
      />
      <div>
        <Button
          size="sm"
          disabled={form.disabled || !valid}
          onClick={() => void form.save({ ...caps, maxPushesPerDay })}
        >
          Save notifications
        </Button>
      </div>
    </SettingsSection>
  );
}

const IDENTITY: Record<SendIdentity, string> = {
  bot: 'Identity check passed: it posts as the bot.',
  mismatch: 'Identity check failed: this token does not post as the bot. Sending stays off.',
  unverified: 'Identity not checked yet. Sending stays off until it is.',
};

function identityText(name: SourceName, on: boolean, identity: SendIdentity | undefined): string {
  if (name === 'github') return 'It posts as the GitHub App, so there is no identity to check.';
  return identity && on ? IDENTITY[identity] : 'Its identity is checked after you save.';
}

function MonitorForm({
  monitor,
  onSave,
}: {
  monitor: NonNullable<HostSettings['monitor']>;
  onSave: HostSettingsFormProps['onSaveMonitor'];
}) {
  const [draft, setDraft] = useState(() => toMonitorDraft(monitor.config));
  const form = useSave(onSave);
  const patch = (name: SourceName, change: Partial<SourceDraft>) => {
    setDraft({ ...draft, [name]: { ...draft[name], ...change } });
    form.edited();
  };

  return (
    <SettingsSection title="What the host watches">
      {SOURCES.map(({ name, label, listLabel }) => {
        const source = draft[name];
        return (
          <div key={name} className="flex flex-col gap-2">
            <SettingRow
              title={label}
              control={
                <Switch
                  aria-label={`Watch ${label}`}
                  checked={source.on}
                  onCheckedChange={(on) => patch(name, { on })}
                />
              }
            />
            {source.on && (
              <>
                <div className="flex flex-wrap gap-2">
                  <Input
                    aria-label={`${label} ${listLabel}`}
                    placeholder={listLabel}
                    className="flex-1 basis-40"
                    value={source.list}
                    onChange={(event) => patch(name, { list: event.target.value })}
                  />
                  <Input
                    aria-label={`Your ${label} name`}
                    placeholder={name === 'slack' ? 'your member id (U…)' : 'your name there'}
                    className="flex-1 basis-40"
                    value={source.user}
                    onChange={(event) => patch(name, { user: event.target.value })}
                  />
                </div>
                <SettingRow
                  title={`Allow sending to ${label}`}
                  description={`Only drafts you send. ${identityText(
                    name,
                    monitor.config[name] !== null,
                    name === 'github' ? undefined : monitor.identities[name]
                  )}`}
                  control={
                    <Switch
                      aria-label={`Allow sending to ${label}`}
                      checked={source.sendAllowed}
                      onCheckedChange={(sendAllowed) => patch(name, { sendAllowed })}
                    />
                  }
                />
              </>
            )}
          </div>
        );
      })}
      <div>
        <Button
          size="sm"
          disabled={form.disabled}
          onClick={() => void form.save(toMonitorConfig(draft, monitor.config))}
        >
          Save sources
        </Button>
      </div>
    </SettingsSection>
  );
}

export function HostSettingsForm({ settings, onSaveCaps, onSaveMonitor }: HostSettingsFormProps) {
  return (
    <>
      <CapsForm caps={settings.caps} onSave={onSaveCaps} />
      {settings.monitor ? (
        <MonitorForm monitor={settings.monitor} onSave={onSaveMonitor} />
      ) : (
        <p className="text-sm text-foreground-muted">
          This host does not say what it watches. Update it to change that here.
        </p>
      )}
    </>
  );
}
