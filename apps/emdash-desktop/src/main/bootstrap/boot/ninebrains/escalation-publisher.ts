import type { EscalationPublisher, FactoryError } from '@emdash/core/runtimes/factory/api';
import { factoryContract } from '@emdash/core/runtimes/factory/api';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote } from '@emdash/wire/state';
import type { FactoryClient } from '@core/features/machines/node/factory-identity/client';

/** Asking again cannot help. */
const REFUSED = ['forbidden_kind', 'invalid_input', 'not_producer'];
/** The host already closed it, so there is nothing left to say. */
const CLOSED = ['not_found', 'not_settleable'];

function closed(result: Result<unknown, { type: FactoryError }>): void {
  if (!result.success && !CLOSED.includes(result.error.type)) throw new Error(result.error.type);
}

/** Runs `subscribe` now and after every connection, each time with a new scope. */
export function perConnection(
  client: Pick<FactoryClient, 'onConnected'>,
  label: string,
  subscribe: (scope: Scope) => void
): () => void {
  let scope: Scope | undefined;
  const renew = () => {
    void scope?.dispose();
    scope = createScope({ label });
    subscribe(scope);
  };
  renew();
  const unsubscribe = client.onConnected(renew);
  return () => {
    unsubscribe();
    void scope?.dispose();
  };
}

/** The `EscalationPublisher` port over the one factory client. */
export function createEscalationPublisher(
  client: Pick<FactoryClient, 'api' | 'onConnected'>
): EscalationPublisher {
  const { escalations } = client.api;
  return {
    async publish(input) {
      const result = await escalations.publish(input);
      if (result.success) return ok(result.data);
      const { type } = result.error;
      if (type === 'forbidden_kind') return err(type);
      return err(REFUSED.includes(type) ? 'invalid_input' : 'unavailable');
    },
    // A new subscription per connection replays every unsettled verdict.
    onVerdict: (handler) =>
      perConnection(client, 'factory-verdicts', (scope) => {
        const verdicts = remote(factoryContract.escalations.verdicts, escalations.verdicts, {
          scope,
        });
        observe(verdicts(undefined).states.value, ({ value }) => value?.forEach(handler), {
          scope,
        });
      }),
    settle: async (id, outcome) => closed(await escalations.settle({ id, outcome })),
    retract: async (id, reason) => closed(await escalations.retract({ id, reason })),
  };
}
