/** Ninebrains: a proposed job's full body with Start, the only way past `proposed` on the desktop. */
import { Button, Sheet } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import { getIntakeClient } from '@core/features/intake/api/browser/client';
import type { DigestLine } from './rows';
import { UntrustedText } from './untrusted-text';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readBody(jobId: string): Promise<string> {
  const result = await (await getIntakeClient()).proposal({ jobId });
  if (!result.success) throw new Error(result.error.message);
  return result.data.body;
}

function ProposalDetail({ jobId, onStarted }: { jobId: string; onStarted: () => void }) {
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    readBody(jobId).then(setBody, (reason: unknown) => setError(messageOf(reason)));
  }, [jobId]);

  const start = async (shown: string) => {
    setBusy(true);
    setError(null);
    try {
      // Exactly the text on screen: main refuses a job that no longer matches it.
      const result = await (await getIntakeClient()).startProposal({ jobId, body: shown });
      if (result.success) return onStarted();
      setError(result.error.message);
      if (result.error.type === 'changed') {
        setBody(null);
        setBody(await readBody(jobId));
      }
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4">
      {body !== null && <UntrustedText text={body} />}
      {error && (
        <p role="alert" className="text-sm text-foreground-destructive">
          {error}
        </p>
      )}
      <div>
        <Button
          size="sm"
          disabled={body === null || busy}
          onClick={() => body !== null && void start(body)}
        >
          Start
        </Button>
      </div>
    </div>
  );
}

export function ProposalDrawer({
  line,
  onClose,
}: {
  line: DigestLine | undefined;
  onClose: () => void;
}) {
  return (
    <Sheet.Root open={line !== undefined} onOpenChange={(open) => !open && onClose()}>
      <Sheet.Content>
        <Sheet.Header>
          <Sheet.Title>{line?.title}</Sheet.Title>
        </Sheet.Header>
        {line && (
          <ProposalDetail key={line.id} jobId={line.id.replace(/^job:/, '')} onStarted={onClose} />
        )}
      </Sheet.Content>
    </Sheet.Root>
  );
}
