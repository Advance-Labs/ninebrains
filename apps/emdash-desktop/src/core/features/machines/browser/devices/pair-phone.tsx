import { SettingsRow } from '@emdash/ui/react/patterns';
import { Alert, Button, Spinner, Text } from '@emdash/ui/react/primitives';
import { useEffect, useRef, useState } from 'react';
import { getFactoryHostClient } from '@core/features/machines/api/browser/factory-host-client';
import {
  factoryHostContract,
  type PairPhoneError,
  type PairPhoneProgress,
} from '@core/features/machines/api/factory-host';
import { runDesktopLiveJob } from '@core/primitives/wire/browser/run-live-job';
import { QrCode } from './qr-code';

type Step =
  | PairPhoneProgress
  | { step: 'asking' }
  | { step: 'paired'; label: string }
  | { step: 'failed'; type: PairPhoneError['type'] };

const FAILURES: Record<PairPhoneError['type'], { title: string; description: string }> = {
  voided: {
    title: 'Someone else used this pairing code',
    description: 'No phone was paired. Start again, and let only your own phone see the code.',
  },
  untrusted_registration: {
    title: 'That was not your phone',
    description: 'An answer arrived that was not made with this code. No phone was paired.',
  },
  presence_refused: {
    title: 'Not confirmed',
    description: 'Nobody confirmed at this computer, so no phone was paired.',
  },
  expired: { title: 'The code expired', description: 'Start again for a new one.' },
  cancelled: { title: 'Pairing stopped', description: 'No phone was paired.' },
  host_refused: {
    title: 'The host did not finish the pairing',
    description: 'Check the status above, then start again.',
  },
  unavailable: { title: 'No factory host', description: 'Set the gateway address first.' },
};

export function PairPhone({ enabled, onPaired }: { enabled: boolean; onPaired(): void }) {
  const [current, setCurrent] = useState<Step | null>(null);
  const running = useRef<AbortController>(undefined);
  // Leaving the panel ends the pairing: a code nobody looks at must not stay valid here.
  useEffect(() => () => running.current?.abort(), []);

  const start = async () => {
    const abort = new AbortController();
    running.current = abort;
    const show = (step: Step | null) => {
      if (running.current === abort && !abort.signal.aborted) setCurrent(step);
    };
    show({ step: 'asking' });
    try {
      const { pairPhone } = await getFactoryHostClient();
      const paired = await runDesktopLiveJob(factoryHostContract.pairPhone, pairPhone, {}, show, {
        signal: abort.signal,
      });
      show(
        paired.success
          ? { step: 'paired', label: paired.data.label }
          : { step: 'failed', type: paired.error?.type ?? 'host_refused' }
      );
      if (paired.success) onPaired();
    } catch {
      show({ step: 'failed', type: 'host_refused' });
    }
  };
  const cancel = () => {
    running.current?.abort();
    setCurrent(null);
  };

  const active = current && current.step !== 'paired' && current.step !== 'failed';
  return (
    <div className="flex flex-col gap-4">
      <SettingsRow
        label="Pair a phone"
        description="Answer the factory's questions from your phone."
        controlClassName="w-auto!"
        control={
          active ? (
            <Button type="button" variant="secondary" size="xs" onClick={cancel}>
              Cancel
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="xs"
              disabled={!enabled}
              onClick={() => void start()}
            >
              Pair a phone
            </Button>
          )
        }
      />
      {current ? <PairingStep current={current} /> : null}
    </div>
  );
}

function PairingStep({ current }: { current: Step }) {
  switch (current.step) {
    case 'asking':
    case 'checking':
      return (
        <div role="status" className="flex items-center gap-2 text-sm text-foreground-muted">
          <Spinner size="sm" />
          {current.step === 'asking'
            ? 'Confirm at this computer to get a code.'
            : 'A phone answered. Checking it…'}
        </div>
      );
    case 'code':
      return (
        <div className="flex flex-wrap items-center gap-5">
          <QrCode text={current.url} label="Pairing code" />
          <ol className="flex min-w-0 flex-1 basis-56 list-decimal flex-col gap-2 pl-5! text-sm">
            <li>Open Tailscale on the phone and connect.</li>
            <li>Scan this code with the phone&apos;s camera.</li>
            <li>Create the passkey the page asks for. The phone then shows six digits.</li>
            <li>Compare them with the digits that appear here.</li>
            <li className="list-none text-foreground-muted">
              The code works once, until{' '}
              {new Date(current.expiresAt).toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit',
              })}
              .
            </li>
          </ol>
        </div>
      );
    case 'confirm':
      return (
        <div role="status" className="flex flex-col gap-2">
          <Text>Does the phone show the same digits?</Text>
          <output aria-label="Digits to compare" className="font-mono text-4xl tracking-wider">
            {current.fingerprint}
          </output>
          <Text tone="muted">
            If they match, confirm in the prompt on this computer. If they differ, refuse it: that
            is not your phone.
          </Text>
        </div>
      );
    case 'paired':
      return (
        <Alert.Root status="success">
          <Alert.Title>{current.label || 'Phone'} is paired</Alert.Title>
        </Alert.Root>
      );
    case 'failed': {
      const { title, description } = FAILURES[current.type];
      return (
        <Alert.Root status="destructive">
          <Alert.Title>{title}</Alert.Title>
          <Alert.Description>{description}</Alert.Description>
        </Alert.Root>
      );
    }
  }
}
