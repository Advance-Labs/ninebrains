/** The four groups exactly as the host derived them: the phone never derives one (§3.3). */
import type { FleetRow } from '@emdash/core/runtimes/factory/api';
import { Badge, Heading, Spinner, Text } from '@emdash/ui/react/primitives';
import type { PhoneWire } from '../lib/host';
import { useLive } from '../lib/live';
import { duration } from './text';

export const GROUPS = [
  ['needs_you', 'Needs you'],
  ['ready_for_review', 'Ready for review'],
  ['working', 'Working'],
  ['done', 'Done'],
] as const;

const CI_TONE = { pending: 'info', green: 'success', red: 'error' } as const;

export function Fleet({ wire, hostNow }: { wire: PhoneWire; hostNow: number | undefined }) {
  const rows = useLive(wire.fleet.rows);
  const escalations = useLive(wire.escalations.list)?.value;

  if (rows?.status === 'error') {
    return (
      <p role="alert">
        <Text>Could not load the fleet.</Text>
      </p>
    );
  }
  if (!rows?.value) return <Spinner />;
  const answered = new Set(escalations?.filter((e) => e.state === 'answered').map((e) => e.id));

  return GROUPS.map(([group, label]) => {
    const mine = rows
      .value!.filter((row) => row.group === group)
      .sort((a, b) => a.sinceMs - b.sinceMs);
    const list = (
      <ul className="rows">
        {mine.map((row) => (
          <Row
            key={row.id}
            row={row}
            hostNow={hostNow}
            waiting={row.escalationIds.some((id) => answered.has(id))}
          />
        ))}
      </ul>
    );
    return (
      <section key={group} aria-label={label}>
        {group === 'done' ? (
          <details>
            <summary>
              {label} ({mine.length})
            </summary>
            {list}
          </details>
        ) : (
          <>
            <Heading level={2}>
              {label} ({mine.length})
            </Heading>
            {list}
          </>
        )}
      </section>
    );
  });
}

function Row({
  row,
  hostNow,
  waiting,
}: {
  row: FleetRow;
  hostNow: number | undefined;
  waiting: boolean;
}) {
  const { pr, diff } = row;
  return (
    <li>
      <div className="row-head">
        <Text>{row.name}</Text>
        {hostNow !== undefined && <Text tone="muted">{duration(hostNow - row.sinceMs)}</Text>}
      </div>
      {row.activity && <Text tone="muted">{row.activity}</Text>}
      <div className="chips">
        {waiting && <Badge tone="info">Waiting for the desktop</Badge>}
        {row.signal === 'no_signal' && <Badge tone="warning">No signal</Badge>}
        {pr && <Badge>#{pr.number}</Badge>}
        {pr && pr.ci !== 'none' && <Badge tone={CI_TONE[pr.ci]}>CI {pr.ci}</Badge>}
        {row.tier && <Badge variant="outline">{row.tier}</Badge>}
        {diff && (
          <Badge variant="outline">
            +{diff.added} −{diff.removed}
          </Badge>
        )}
      </div>
    </li>
  );
}
