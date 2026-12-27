import { Badge, RelativeTime } from '@emdash/ui/react/primitives';
import { useState, type ReactNode } from 'react';
import { groupRows, type DigestLine, type MissionRow } from './rows';
import { UntrustedText } from './untrusted-text';

const DIGEST_LABEL: Record<DigestLine['kind'], string> = {
  proposal: 'Proposal',
  blocked: 'Blocked',
  stall: 'Quiet for 15 minutes',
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

function Heading({ children }: { children: ReactNode }) {
  return <h2 className="text-sm font-semibold text-foreground">{children}</h2>;
}

export function MissionControlList({ rows, digest, onOpen, renderChips }: MissionControlListProps) {
  const [showDone, setShowDone] = useState(false);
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
            {digest.map((line) => (
              <li key={line.id} className="flex flex-col gap-1">
                {line.kind === 'proposal' ? (
                  <button
                    type="button"
                    className="cursor-pointer text-left text-xs text-foreground-muted hover:underline"
                    onClick={() => onOpen(line)}
                  >
                    {DIGEST_LABEL.proposal}: {line.title}
                  </button>
                ) : (
                  <span className="text-xs text-foreground-muted">
                    {DIGEST_LABEL[line.kind]}: {line.title}
                  </span>
                )}
                {line.detail && <UntrustedText text={line.detail} />}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
