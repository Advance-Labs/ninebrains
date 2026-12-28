/** Ninebrains: answers to a host escalation, as the desktop (V-05). Main asks for presence on Send. */
import type { Escalation } from '@emdash/core/runtimes/factory/api';
import { Button, toast } from '@emdash/ui/react/primitives';
import { useState } from 'react';
import { getMissionControlClient } from '../api/browser/client';

export function EscalationActions({
  escalation,
  choiceIds,
}: {
  escalation: Escalation;
  choiceIds: string[];
}) {
  const [busy, setBusy] = useState(false);
  const { id, bindingHash, revision } = escalation;

  const answer = async (choiceId: string) => {
    setBusy(true);
    try {
      // Of exactly what is on screen: the host refuses an answer to anything newer.
      const client = await getMissionControlClient();
      const result = await client.answer({ id, choiceId, bindingHash, revision });
      if (!result.success) toast.error('Not answered', { description: result.error.message });
    } catch (error) {
      toast.error('Not answered', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      {escalation.choices
        .filter((choice) => choiceIds.includes(choice.id))
        .map((choice) => (
          <Button
            key={choice.id}
            size="sm"
            variant={choice.destructive ? 'primary' : 'secondary'}
            tone={choice.destructive ? 'destructive' : 'neutral'}
            disabled={busy}
            onClick={() => void answer(choice.id)}
          >
            {choice.label}
          </Button>
        ))}
    </div>
  );
}
