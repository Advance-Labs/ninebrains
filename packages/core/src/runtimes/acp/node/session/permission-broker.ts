import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { canonicalJson } from '#primitives/canonical-json/api';
import {
  acpPermissionBoundSchema,
  type AcpPermissionBound,
  type AcpPermissionRequest,
} from '#runtimes/acp/api';

type PermissionResolver = (response: RequestPermissionResponse) => void;

export class PermissionBroker {
  private readonly resolvers = new Map<string, PermissionResolver>();
  /** Ninebrains: one broker per session, so an approval never carries over to another. */
  private readonly sessionEpoch = crypto.randomUUID();

  constructor(private readonly provider: string) {}

  /** Ninebrains: what a phone approves (E-03). Without it only the in-app band can answer. */
  bind(toolCall: RequestPermissionRequest['toolCall'] | undefined): AcpPermissionBound | undefined {
    if (toolCall?.rawInput == null) return undefined;
    try {
      return acpPermissionBoundSchema.safeParse({
        type: 'tool',
        provider: this.provider,
        toolName: toolCall.title ?? toolCall.kind ?? 'tool',
        toolCallId: toolCall.toolCallId,
        inputJson: canonicalJson(toolCall.rawInput),
        sessionEpoch: this.sessionEpoch,
      }).data;
    } catch {
      return undefined;
    }
  }

  request(request: AcpPermissionRequest): Promise<RequestPermissionResponse> {
    return new Promise<RequestPermissionResponse>((resolve) => {
      this.resolvers.set(request.requestId, resolve);
    });
  }

  settle(requestId: string, optionId: string): boolean {
    const resolver = this.resolvers.get(requestId);
    if (!resolver) return false;
    this.resolvers.delete(requestId);
    resolver({ outcome: { outcome: 'selected', optionId } });
    return true;
  }

  cancel(requestId: string): boolean {
    const resolver = this.resolvers.get(requestId);
    if (!resolver) return false;
    this.resolvers.delete(requestId);
    resolver({ outcome: { outcome: 'cancelled' } });
    return true;
  }

  drain(requests: readonly AcpPermissionRequest[]): void {
    for (const request of requests) {
      this.cancel(request.requestId);
    }
  }
}
