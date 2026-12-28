/** Drafts to send or discard, proposals, and what happened overnight (§3.2). */
import {
  foldDigest,
  type DigestItem,
  type Escalation,
  type EscalationChoice,
} from '@emdash/core/runtimes/factory/api';
import { Badge, Button, Heading, Spinner, Text } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import type { PhoneWire } from '../lib/host';
import { useLive } from '../lib/live';
import { prove } from '../lib/passkey';
import type { StoredDevice } from '../lib/store';
import { phoneChoices, prepareAnswer, TICKET_REFRESH_MS, type Ticket } from '../needs-you/answer';
import { flagText, outcome, refusalText, reveal } from '../needs-you/text';
import { duration } from './text';
import { useAsked } from './use-asked';

const WINDOW_MS = 24 * 3_600_000;

export function Digest({
  wire,
  device,
  hostNow,
}: {
  wire: PhoneWire;
  device: StoredDevice;
  hostNow: number | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  const { data: items, failed } = useAsked(
    (now) => wire.digest.list({ since: now - WINDOW_MS }),
    hostNow
  );
  const escalations = useLive(wire.escalations.list)?.value;
  if (hostNow === undefined || !escalations || (!items && !failed)) return <Spinner />;

  const drafts = escalations
    .filter(
      (e) =>
        e.kind === 'draft' &&
        // One answered here stays a day, so its outcome is seen.
        (e.state === 'open' ||
          e.state === 'answered' ||
          (e.answer?.deviceId === device.deviceId && (e.settledAt ?? 0) > hostNow - WINDOW_MS))
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  const draftIds = new Set(drafts.map((e) => e.id));
  // In the host's order: pinned, then what waits for an answer, then the rest.
  const lines = (items ?? []).filter(
    (item) => !item.escalationId || !draftIds.has(item.escalationId)
  );
  const { shown, more } = foldDigest(
    [...drafts, ...lines].map(({ id }) => id),
    showAll ? Infinity : undefined
  );
  const isShown = ({ id }: { id: string }) => shown.includes(id);
  const proposals = lines.filter((item) => item.kind === 'proposal');
  const activity = lines.filter((item) => item.kind !== 'proposal');

  return (
    <>
      {failed && (
        <p role="alert">
          <Text>Could not load the digest.</Text>
        </p>
      )}
      <section aria-label="Drafts">
        <Heading level={2}>Drafts ({drafts.length})</Heading>
        <ul className="rows">
          {drafts.filter(isShown).map((e) => (
            <Draft key={e.id} live={e} wire={wire} device={device} hostNow={hostNow} />
          ))}
        </ul>
      </section>
      <section aria-label="Proposals">
        <Heading level={2}>Proposals ({proposals.length})</Heading>
        {proposals.length > 0 && <Text tone="muted">Start these on the Mac.</Text>}
        <Lines items={proposals.filter(isShown)} hostNow={hostNow} />
      </section>
      <section aria-label="Activity">
        <Heading level={2}>Activity ({activity.length})</Heading>
        <Lines items={activity.filter(isShown)} hostNow={hostNow} />
      </section>
      {more > 0 && (
        <Button variant="secondary" onClick={() => setShowAll(true)}>
          {more} more
        </Button>
      )}
    </>
  );
}

function Lines({ items, hostNow }: { items: DigestItem[]; hostNow: number }) {
  return (
    <ul className="rows">
      {items.map((item) => (
        <li key={item.id}>
          <div className="row-head">
            <Text>{reveal(item.title)}</Text>
            <Text tone="muted">{duration(hostNow - item.at)}</Text>
          </div>
          <Text tone="muted">{item.summary}</Text>
          {item.count > 1 && (
            <div className="chips">
              <Badge>{item.count}×</Badge>
            </div>
          )}
          {item.quote !== null && <Untrusted text={item.quote} />}
        </li>
      ))}
    </ul>
  );
}

/** Text from outside, as plain text and set apart from the app's own words (R5-20). */
function Untrusted({ text }: { text: string }) {
  return (
    <div className="untrusted">
      <Text variant="caption">Written by someone else. Not from Ninebrains.</Text>
      <pre>{reveal(text)}</pre>
    </div>
  );
}

function Draft({
  live,
  wire,
  device,
  hostNow,
}: {
  live: Escalation;
  wire: PhoneWire;
  device: StoredDevice;
  hostNow: number;
}) {
  const [open, setOpen] = useState(false);
  const status = outcome(live, device.deviceId, undefined);
  return (
    <li>
      <Button
        variant="secondary"
        className="draft"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {reveal(live.title)}
      </Button>
      <Text tone="muted">
        {status ?? `Expires in ${duration(Math.max(0, live.expiresAt - hostNow))}`}
      </Text>
      {open && (
        <DraftDetail live={live} wire={wire} device={device} onLater={() => setOpen(false)} />
      )}
    </li>
  );
}

function DraftDetail({
  live,
  wire,
  device,
  onLater,
}: {
  live: Escalation;
  wire: PhoneWire;
  device: StoredDevice;
  onLater: () => void;
}) {
  // What the reader is looking at. A new text never slides in under the finger.
  const [read, setRead] = useState(live);
  const changed = live.revision !== read.revision || live.bindingHash !== read.bindingHash;
  const [ticket, setTicket] = useState<Ticket>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const open = live.state === 'open';

  useEffect(() => {
    if (!open || changed) return;
    let stopped = false;
    prepareAnswer(wire, read, device.deviceId).then(
      (next) => !stopped && setTicket(next),
      (cause) => !stopped && setError(messageOf(cause))
    );
    const refresh = setTimeout(() => setAttempt((n) => n + 1), TICKET_REFRESH_MS);
    return () => {
      stopped = true;
      clearTimeout(refresh);
      setTicket(undefined);
    };
  }, [wire, read, device.deviceId, open, changed, attempt]);

  async function answer(choice: EscalationChoice) {
    const { binding, challenge } = ticket!.get(choice.id)!;
    setBusy(true);
    setError(undefined);
    try {
      const proof = await prove(challenge, device.credentialId).catch(() => {
        throw new Error('Face ID did not finish, so nothing was sent.');
      });
      const result = await wire.escalations.answer({ binding, proof });
      if (!result.success) throw new Error(refusalText(result.error.type));
      // The draft stays open with a spent nonce: opening it again gets a new one.
      if (choice.id === 'later') return onLater();
    } catch (cause) {
      setError(messageOf(cause));
      setAttempt((n) => n + 1); // the nonce may be spent
    }
    setBusy(false);
  }

  if (read.bound.type !== 'draft') return null;
  const { source, container, thread } = read.bound.target;
  return (
    <>
      <Text>To</Text>
      <Text tone="muted">
        {reveal([source, container, thread].filter((part) => part !== null).join(', '))}
      </Text>
      <pre className="draft-text">
        {flagText(reveal(read.bound.text)).map((part, index) =>
          part.flag ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>
        )}
      </pre>
      {read.untrustedText !== null && <Untrusted text={read.untrustedText} />}
      {open && changed && (
        <div role="alert">
          <Text>This draft changed. What you read is no longer what it sends.</Text>
          <Button
            variant="secondary"
            onClick={() => {
              setError(undefined);
              setRead(live);
            }}
          >
            Show the new version
          </Button>
        </div>
      )}
      {error && open && !changed && (
        <p role="alert">
          <Text>{error}</Text>
        </p>
      )}
      {open && (
        <div className="chips">
          {phoneChoices(read).map((choice) => (
            <Button
              key={choice.id}
              variant={choice.destructive ? 'destructive' : 'secondary'}
              disabled={!ticket || changed || busy}
              onClick={() => void answer(choice)}
            >
              {choice.label}
              {choice.destructive && ' (destructive)'}
            </Button>
          ))}
        </div>
      )}
    </>
  );
}

const messageOf = (cause: unknown) =>
  cause instanceof Error && cause.name === 'Error'
    ? cause.message
    : 'Lost the connection. Try again.';
