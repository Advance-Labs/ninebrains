import { SettingsCard } from '@emdash/ui/react/patterns';

/** Ninebrains: placeholder for Machines → Devices (V-02). Shown only with FACTORY_ENABLED. */
export function DevicesPanel() {
  return (
    <SettingsCard>
      <div className="p-4 text-sm text-foreground-muted">Device pairing is not available yet.</div>
    </SettingsCard>
  );
}
