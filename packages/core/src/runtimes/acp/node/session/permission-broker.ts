import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { canonicalJson } from '#primitives/canonical-json/api';
import {
  acpPermissionBoundSchema,
  type AcpPermissionBound,
  type AcpPermissionRequest,
} from '#runtimes/acp/api';

type ToolCall = RequestPermissionRequest['toolCall'];

/**
 * Ninebrains: whether the ACP `kind` and the input alone say what would run, for a tool whose own
 * name is unknown. The title and content are not signed, so what only they say does not count.
 * Codex sends such requests: an MCP approval with just `{serverName, schema}`, a command with just
 * `{cwd}`, and SOCKS network access whose host is only in the title.
 */
function showsAction({ title, kind, rawInput }: ToolCall): boolean {
  if (!title || !kind || kind === 'other') return false;
  if (typeof rawInput !== 'object' || rawInput === null) return false;
  if (Object.keys(rawInput).length === 0) return false;
  if (kind !== 'execute') return true;
  const { command, url } = rawInput as { command?: unknown; url?: unknown };
  const shows = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  return shows(url) || (shows(command) && !title.includes(' network access to '));
}

type PermissionResolver = (response: RequestPermissionResponse) => void;

export class PermissionBroker {
  private readonly resolvers = new Map<string, PermissionResolver>();
  /** Ninebrains: one broker per session, so an approval never carries over to another. */
  private readonly sessionEpoch = crypto.randomUUID();

  private readonly toolNames = new Map<string, string>();

  constructor(private readonly provider: string) {}

  /** Ninebrains: the provider's own name for a call, from its tool call update. */
  nameTool(toolCallId: string, toolName: string): void {
    this.toolNames.set(toolCallId, toolName);
  }

  /** Ninebrains: what a phone approves (E-03). Without it only the in-app band can answer. */
  bind(toolCall: ToolCall | undefined): AcpPermissionBound | undefined {
    if (toolCall?.rawInput == null) return undefined;
    const toolName = this.toolNames.get(toolCall.toolCallId);
    if (!toolName && !showsAction(toolCall)) return undefined;
    try {
      return acpPermissionBoundSchema.safeParse({
        type: 'tool',
        provider: this.provider,
        toolName: toolName ?? toolCall.kind,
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
