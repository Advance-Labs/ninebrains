/** Ninebrains: factory stats (V-04), with what the host counts (V-05). */
import { Button, Popover } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import type { FactoryStats } from '@core/features/brain/api';
import type { HostStats } from '../api/contract';

/** `host` is null without a host, or while it does not answer. */
export type Stats = FactoryStats & { host: HostStats | null };

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const Line = ({ label, value }: { label: string; value: string | number }) => (
  <p className="text-sm text-foreground">
    {label}: {value}
  </p>
);

export function StatsPopover({ load }: { load: () => Promise<Stats> }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const host = stats?.host;
  return (
    <Popover.Root
      // Read on each open, so the numbers are never older than the popover.
      onOpenChange={(open) => {
        if (open) void load().then(setStats, () => setStats(null));
      }}
    >
      <Popover.Trigger render={<Button variant="ghost" size="sm" />}>Stats</Popover.Trigger>
      <Popover.Content align="end">
        <Line
          label="PRs merged unchanged / opened"
          value={stats ? `${stats.mergedUnchanged} / ${stats.opened}` : '…'}
        />
        {host && (
          <>
            <Line
              label="Pings per job, last 7 days"
              value={host.pingsPerJob === null ? 'no jobs yet' : host.pingsPerJob.toFixed(1)}
            />
            <Line
              label="Median time to answer"
              value={
                host.medianAnswerMs === null ? 'no answers yet' : duration(host.medianAnswerMs)
              }
            />
            <Line
              label="Pushes today / this week"
              value={`${host.pushesToday} / ${host.pushesThisWeek}`}
            />
          </>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
