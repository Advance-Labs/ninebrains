/** Is the monitor listening, can this phone be reached, does the host need a reboot (§3.5). */
import type { MonitorStatus } from '@emdash/core/runtimes/factory/api';
import { Badge, Spinner, Text } from '@emdash/ui/react/primitives';
import type { PhoneWire } from '../lib/host';
import { hostLine, pushLine, sourceLine, triageLine, type StatusLine } from './text';
import { useAsked } from './use-asked';

export function Status({ wire, hostNow }: { wire: PhoneWire; hostNow: number | undefined }) {
  const { data, failed } = useAsked(() => wire.monitor.status(), hostNow);
  return (
    <>
      {failed && (
        <p role="alert">
          <Text>Could not load the status.</Text>
        </p>
      )}
      {data && hostNow !== undefined ? (
        <Lines status={data} hostNow={hostNow} />
      ) : (
        !failed && <Spinner />
      )}
    </>
  );
}

function Lines({ status, hostNow }: { status: MonitorStatus; hostNow: number }) {
  const lines: Array<[string, StatusLine]> = [
    ['GitHub', sourceLine(status.github, hostNow)],
    ['Linear', sourceLine(status.linear, hostNow)],
    ['Slack', sourceLine(status.slack, hostNow)],
    ['Triage', triageLine(status.triage, hostNow)],
    ['Notifications', pushLine(status.push)],
    ['Host', hostLine(status.host, hostNow)],
  ];
  return (
    <ul className="rows">
      {lines.map(([name, { text, tone }]) => (
        <li key={name}>
          <Text>{name}</Text>
          <div className="chips">
            <Badge tone={tone}>{text}</Badge>
          </div>
        </li>
      ))}
    </ul>
  );
}
