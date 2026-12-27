/** M-02: the waiting requests, one request in full, and the answer (contracts §3.1). */
import {
  canonicalJson,
  type Escalation,
  type EscalationChoice,
} from '@emdash/core/runtimes/factory/api';
import { Badge, Button, Heading, RelativeTime, Spinner, Text } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import type { PhoneWire } from '../lib/host';
import { useLive } from '../lib/live';
import { prove } from '../lib/passkey';
import type { StoredDevice } from '../lib/store';
import { phoneChoices, prepareAnswer, TICKET_REFRESH_MS, type Ticket } from './answer';
import { Markdown, Payload, UntrustedText } from './payload';
import { outcome, refusalText } from './text';

const KINDS: Record<Escalation['kind'], string> = {
  permission: 'Permission',
  question: 'Question',
  draft: 'Draft',
  host: 'Host',
};

/** The revision this phone answered, per request. It outlives a lost connection. */
export type Answered = Map<string, number>;

export function NeedsYou({
  wire,
  device,
  answered,
}: {
  wire: PhoneWire;
  device: StoredDevice;
  answered: Answered;
}) {
  const list = useLive(wire.escalations.list);
  const [selected, setSelected] = useState<string>();

  if (list?.status === 'error') {
    return (
      <p role="alert">
        <Text>Could not load the requests.</Text>
      </p>
    );
  }
  if (!list?.value) return <Spinner />;

  const current = list.value.find((e) => e.id === selected);
  if (current) {
    return (
      <Request
        key={current.id}
        live={current}
        wire={wire}
        device={device}
        answered={answered}
        onBack={() => setSelected(undefined)}
      />
    );
  }
  const waiting = list.value
    .filter((e) => e.state === 'open' || e.state === 'answered')
    .sort((a, b) => a.createdAt - b.createdAt);
  return (
    <>
      <Heading level={2}>Needs you</Heading>
      {waiting.length === 0 && <Text>Nothing is waiting for you.</Text>}
      <ul className="requests">
        {waiting.map((e) => {
          const status = outcome(e, device.deviceId, answered.get(e.id));
          return (
            <li key={e.id}>
              <Button variant="secondary" className="request" onClick={() => setSelected(e.id)}>
                <span className="request-title">{e.title}</span>
                <span className="request-meta">
                  <span>{KINDS[e.kind]}</span> <RelativeTime value={e.createdAt} />{' '}
                  {status && <span>{status}</span>}{' '}
                  {e.state === 'open' && e.urgency === 'digest' && e.kind !== 'draft' && (
                    <Badge>Later</Badge>
                  )}
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Request({
  live,
  wire,
  device,
  answered,
  onBack,
}: {
  live: Escalation;
  wire: PhoneWire;
  device: StoredDevice;
  answered: Answered;
  onBack: () => void;
}) {
  // The request on the screen, whose payload is the one checked and signed. `live` gives only the
  // state, the answer and the expiry. The payload itself is compared, because the host's revision
  // and hash are only claims about it.
  const [read, setRead] = useState(live);
  const changed =
    live.revision !== read.revision ||
    live.bindingHash !== read.bindingHash ||
    canonicalJson(live.bound) !== canonicalJson(read.bound);

  const [ticket, setTicket] = useState<Ticket>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [fits, setFits] = useState(false);
  const open = live.state === 'open';
  const status = outcome(live, device.deviceId, answered.get(live.id));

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
      if (choice.id === 'later') return onBack();
      answered.set(live.id, binding.revision);
    } catch (cause) {
      setError(messageOf(cause));
      setAttempt((n) => n + 1); // the nonce may be spent
    }
    setBusy(false);
  }

  const tooLong = read.bound.type === 'tool' && !fits;
  const choices = phoneChoices(read);
  return (
    <>
      <Button onClick={onBack}>Back</Button>
      <Heading level={2}>{read.title}</Heading>
      {status && (
        <p role="status" className="outcome">
          <Text>{status}</Text>
        </p>
      )}
      {open && changed && (
        <div role="alert">
          <Text>This request changed. What you read is no longer what it asks.</Text>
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
      <Markdown text={read.body} />
      <Payload bound={read.bound} onFits={setFits} />
      {read.untrustedText !== null && <UntrustedText text={read.untrustedText} />}
      {error && open && !changed && (
        <p role="alert">
          <Text>{error}</Text>
        </p>
      )}
      {open && (
        <>
          {choices.every((choice) => choice.id === 'later') && (
            <Text>Go to the Mac to answer this.</Text>
          )}
          {tooLong && choices.some((choice) => choice.destructive) && (
            <Text>Too long to show on one screen: to allow it, open on the Mac.</Text>
          )}
          <div className="choices">
            {choices.map((choice) => (
              <Button
                key={choice.id}
                className="choice"
                variant={choice.destructive ? 'destructive' : 'secondary'}
                disabled={!ticket || changed || busy || (choice.destructive && tooLong)}
                onClick={() => void answer(choice)}
              >
                {choice.label}
                {choice.destructive && ' (destructive)'}
                {choice.id === read.recommended && ' (recommended)'}
              </Button>
            ))}
          </div>
          <Text>Expires {new Date(live.expiresAt).toLocaleString([], EXPIRY)}</Text>
        </>
      )}
    </>
  );
}

const EXPIRY = { weekday: 'short', hour: 'numeric', minute: '2-digit' } as const;

const messageOf = (cause: unknown) =>
  cause instanceof Error && cause.name === 'Error'
    ? cause.message
    : 'Lost the connection. Go back and open it again.';
