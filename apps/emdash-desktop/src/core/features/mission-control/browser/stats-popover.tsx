/** Ninebrains: factory stats (V-04). Stage B has one number; V-05 adds the rest. */
import { Button, Popover } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type { FactoryStats } from '@core/features/brain/api';

export function StatsPopover({ load }: { load: () => Promise<FactoryStats> }) {
  const [stats, setStats] = useState<FactoryStats | null>(null);
  return (
    <Popover.Root
      // Read on each open, so the numbers are never older than the popover.
      onOpenChange={(open) => {
        if (open) void load().then(setStats, () => setStats(null));
      }}
    >
      <Popover.Trigger render={<Button variant="ghost" size="sm" />}>Stats</Popover.Trigger>
      <Popover.Content align="end">
        <p className="text-sm text-foreground">
          PRs merged unchanged / opened:{' '}
          {stats ? `${stats.mergedUnchanged} / ${stats.opened}` : '…'}
        </p>
      </Popover.Content>
    </Popover.Root>
  );
}
