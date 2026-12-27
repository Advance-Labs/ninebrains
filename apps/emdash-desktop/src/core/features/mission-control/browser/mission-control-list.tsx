import { DIGEST_LINES } from '@emdash/core/runtimes/factory/api';
import { Badge, Button, RelativeTime } from '@emdash/ui/react/primitives';
import { useState, type ReactNode } from 'react';
import { EscalationActions } from './escalation-actions';
import { HostLink } from './host-link';
import { groupRows, type DigestLine, type MissionRow } from './rows';
import { UntrustedText } from './untrusted-text';

const DIGEST_LABEL: Record<DigestLine['kind'], string> = {
  proposal: 'Proposal',
  blocked: 'Blocked',
  stall: 'Quiet for 15 minutes',
  draft: 'Draft reply',
  event: 'Event',
  factory: 'Factory',
};

export type MissionControlListProps = {
  rows: MissionRow[];
  digest: DigestLine[];
  /** A row, or a proposal's digest line. */
  onOpen: (item: { id: string }) => void;
  /** PR, CI and diff chips, which need the task stores. */
  renderChips?: (row: MissionRow) => ReactNode;
};

function Row({
  row,
  onOpen,
  renderChips,
}: {
  row: MissionRow;
} & Pick<MissionControlListProps, 'onOpen' | 'renderChips'>) {
  return (
    <li
      data-testid="mission-row"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-background-secondary px-3 py-2"
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 basis-48 cursor-pointer flex-col text-left"
        onClick={() => onOpen(row)}
      >
        <span className="truncate text-sm font-medium text-foreground">{row.name}</span>
        <span className="truncate text-xs text-foreground-muted">{row.activity}</span>
      </button>
      {renderChips?.(row)}
      {row.tier && <Badge>{row.tier}</Badge>}
      {row.signal === 'no_signal' && row.group !== 'done' && <Badge>no signal</Badge>}
      <RelativeTime value={row.since} compact className="text-xs text-foreground-passive" />
    </li>
  );
}

function DigestEntry({
  line,
  onOpen,
}: { line: DigestLine } & Pick<MissionControlListProps, 'onOpen'>) {
  const text = `${DIGEST_LABEL[line.kind]}: ${line.title}`;
  return (
    <li data-testid="digest-line" className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {line.kind === 'proposal' ? (
          <button
            type="button"
            className="cursor-pointer text-left text-xs text-foreground-muted hover:underline"
            onClick={() => onOpen(line)}
          >
            {text}
          </button>
        ) : (
          <span className="text-xs text-foreground-muted">{text}</span>
        )}
        {(line.count ?? 1) > 1 && <Badge>{line.count}</Badge>}
        <HostLink url={line.url} />
      </div>
      {line.summary && <p className="text-xs text-foreground-muted">{line.summary}</p>}
      {line.draft?.untrustedText && <UntrustedText text={line.draft.untrustedText} />}
      {line.draft && <span className="text-xs text-foreground-muted">Sends exactly this:</span>}
      {line.detail && <UntrustedText text={line.detail} />}
      {line.draft && <EscalationActions escalation={line.draft} choiceIds={['send', 'discard']} />}
    </li>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h2 className="text-sm font-semibold text-foreground">{children}</h2>;
}

export function MissionControlList({ rows, digest, onOpen, renderChips }: MissionControlListProps) {
  const [showDone, setShowDone] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const folded = !showAll && digest.length > DIGEST_LINES;
  const groups = groupRows(rows);
  const list = (items: MissionRow[]) => (
    <ul className="flex flex-col gap-1.5">
      {items.map((row) => (
        <Row key={row.id} row={row} onOpen={onOpen} renderChips={renderChips} />
      ))}
    </ul>
  );
  const section = (title: string, items: MissionRow[]) =>
    items.length > 0 && (
      <section className="flex flex-col gap-2">
        <Heading>
          {title} ({items.length})
        </Heading>
        {list(items)}
      </section>
    );

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4">
      {rows.length === 0 && digest.length === 0 && (
        <p className="text-sm text-foreground-muted">
          Nothing is running. Start a task, or, once the factory is on, add the label factory:ready
          to a GitHub issue in a watched repository.
        </p>
      )}
      {section('Needs you', groups.needs_you)}
      {section('Ready for review', groups.ready_for_review)}
      {section('Working', groups.working)}
      {groups.done.length > 0 && (
        <section className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showDone}
            className="cursor-pointer text-left"
            onClick={() => setShowDone(!showDone)}
          >
            <Heading>Done / idle ({groups.done.length})</Heading>
          </button>
          {showDone && list(groups.done)}
        </section>
      )}
      {digest.length > 0 && (
        <section className="flex flex-col gap-2" data-testid="mission-digest">
          <Heading>Digest</Heading>
          <ul className="flex flex-col gap-2">
            {(folded ? digest.slice(0, DIGEST_LINES - 1) : digest).map((line) => (
              <DigestEntry key={line.id} line={line} onOpen={onOpen} />
            ))}
          </ul>
          {folded && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
                {digest.length - DIGEST_LINES + 1} more
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
