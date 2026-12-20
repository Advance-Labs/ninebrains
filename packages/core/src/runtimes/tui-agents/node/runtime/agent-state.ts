import { peek } from '@emdash/wire/state';
import type { TuiAgentState } from '#runtimes/tui-agents/api';
import {
  produceCell,
  type TuiAgentStatesListModel,
  type TuiSessionsListModel,
} from '#runtimes/tui-agents/node/state/live-models';
import type { ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import type { CanonicalHookEvent } from '#services/agent-plugins/api/plugins';
import { defaultHookEventParser } from '#services/agent-plugins/api/plugins/helpers';

const ATTENTION_NOTIFICATION_TYPES = new Set([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
]);

export type ProviderSessionIdChangedHandler = (
  conversationId: string,
  providerSessionId: string
) => void;

export type AgentStateChangedHandler = (conversationId: string, state: TuiAgentState) => void;

export class TuiAgentStates {
  // Ninebrains: subagent ids still running per conversation. Claude fires Stop when the main
  // turn ends even while background subagents keep working, so Stop must not complete the
  // conversation until this set drains.
  private readonly runningSubagents = new Map<string, Set<string>>();

  constructor(
    private readonly sessions: TuiSessionsListModel,
    private readonly agentStates: TuiAgentStatesListModel,
    private readonly now: () => number,
    private readonly onProviderSessionIdChanged?: ProviderSessionIdChangedHandler,
    private readonly onAgentStateChanged?: AgentStateChangedHandler
  ) {}

  applyRawHookEvent(
    conversationId: string,
    provider: Pick<ResolvedTuiProvider, 'parseHookEvent'> | null,
    eventType: string,
    body: Record<string, unknown>
  ): void {
    const event =
      provider?.parseHookEvent?.(eventType, body) ?? defaultHookEventParser(eventType, body);
    this.applyCanonicalEvent(conversationId, undefined, event);
  }

  applyCanonicalEvent(
    conversationId: string,
    providerId: string | undefined,
    event: CanonicalHookEvent
  ): void {
    if (event.kind === 'ignore') return;
    if (event.kind === 'session') {
      this.setProviderSessionId(conversationId, event.providerSessionId);
      return;
    }
    if (event.kind === 'subagent') {
      this.applySubagentEvent(conversationId, providerId, event.phase, event.agentId);
      return;
    }

    if (event.providerSessionId) {
      this.setProviderSessionId(conversationId, event.providerSessionId);
    }

    if (event.type === 'start') {
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'working',
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    if (event.type === 'stop') {
      // Main turn ended but background subagents are still running: stay 'working'. The main
      // agent resumes when they report back, and its next Stop completes the conversation.
      if (this.runningSubagents.get(conversationId)?.size) return;
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'completed',
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    if (event.type === 'error') {
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'error',
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    // Claude's idle reminder ("waiting for your input") fires ~60s after the main turn's Stop
    // even while background subagents are still running; it must not end 'working' any more
    // than that Stop did. Permission prompts still surface: a subagent may need approval.
    if (
      event.notificationType === 'idle_prompt' &&
      this.runningSubagents.get(conversationId)?.size
    ) {
      return;
    }

    const status =
      event.notificationType && ATTENTION_NOTIFICATION_TYPES.has(event.notificationType)
        ? 'awaiting-input'
        : 'idle';
    this.setStatus(conversationId, {
      providerId,
      source: 'hook',
      status,
      notificationType: event.notificationType,
      title: event.title,
      message: event.message,
      lastAssistantMessage: event.lastAssistantMessage,
    });
  }

  markInputSubmitted(
    conversationId: string,
    provider: Pick<ResolvedTuiProvider, 'hooks'> | null,
    data: string
  ): void {
    if (!data.includes('\r')) return;
    if (provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('start'))
      return;
    this.setStatus(conversationId, { status: 'working', source: 'input' });
  }

  markInitialPromptSubmitted(
    conversationId: string,
    providerId: string,
    provider: Pick<ResolvedTuiProvider, 'hooks'> | null,
    initialPrompt: string | undefined
  ): void {
    if (!initialPrompt?.trim()) return;
    if (provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('start'))
      return;
    this.setStatus(conversationId, { providerId, status: 'working', source: 'input' });
  }

  // Ninebrains: raw pty output means the agent is doing something. For a provider that
  // has a start hook, the hook is the authoritative 'working' signal, so output only feeds
  // the runtime's idle-timer safety net and must not promote here. For a provider without
  // one (e.g. codex), promote idle/completed to 'working' so its spinner appears at all.
  // Never override 'awaiting-input'/'error' (meaningful states that can sit silent), and
  // never clobber an existing 'working' (it may carry a hook's title/message).
  markOutputActivity(
    conversationId: string,
    providerId: string | undefined,
    provider: Pick<ResolvedTuiProvider, 'hooks'> | null
  ): void {
    if (provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('start'))
      return;
    const current = this.current(conversationId)?.status;
    if (current === 'working' || current === 'awaiting-input' || current === 'error') return;
    this.setStatus(conversationId, { providerId, status: 'working', source: 'output' });
  }

  // Ninebrains: safety net for a missed stop/idle signal (e.g. a dropped Stop hook, or a
  // session_id change that misroutes it). Only clears a stale 'working'; an 'awaiting-input'
  // prompt is left alone because it can legitimately sit with no further output.
  resetIdleIfWorking(conversationId: string): void {
    if (this.current(conversationId)?.status !== 'working') return;
    // A dropped SubagentStop would otherwise pin the spinner forever; the silence that
    // triggered this reset means nothing is running.
    this.runningSubagents.delete(conversationId);
    this.setStatus(conversationId, { status: 'idle' });
  }

  private applySubagentEvent(
    conversationId: string,
    providerId: string | undefined,
    phase: 'start' | 'stop',
    agentId: string
  ): void {
    let running = this.runningSubagents.get(conversationId);
    if (phase === 'stop') {
      running?.delete(agentId);
      return;
    }
    if (!running) this.runningSubagents.set(conversationId, (running = new Set()));
    running.add(agentId);
    // A subagent starting is work in progress, unless a prompt is waiting on the user.
    if (this.current(conversationId)?.status === 'awaiting-input') return;
    this.setStatus(conversationId, { providerId, source: 'hook', status: 'working' });
  }

  setProviderSessionId(conversationId: string, providerSessionId: string): void {
    let changed = false;
    produceCell(this.sessions.states.list, (draft) => {
      const session = draft[conversationId];
      if (!session || session.sessionId === providerSessionId) return;
      session.sessionId = providerSessionId;
      changed = true;
    });
    if (changed) this.onProviderSessionIdChanged?.(conversationId, providerSessionId);
  }

  resetToIdle(conversationId: string): void {
    this.runningSubagents.delete(conversationId);
    this.setStatus(conversationId, { status: 'idle' });
  }

  clear(conversationId: string): void {
    this.runningSubagents.delete(conversationId);
    produceCell(this.agentStates.states.list, (draft) => {
      delete draft[conversationId];
    });
  }

  current(conversationId: string): TuiAgentState | undefined {
    return peek(this.agentStates.states.list)[conversationId];
  }

  restore(state: TuiAgentState): void {
    produceCell(this.agentStates.states.list, (draft) => {
      draft[state.conversationId] = state;
    });
  }

  private setStatus(
    conversationId: string,
    patch: Omit<Partial<TuiAgentState>, 'conversationId' | 'updatedAt'>
  ): void {
    let changedState: TuiAgentState | undefined;
    produceCell(this.agentStates.states.list, (draft) => {
      const previous = draft[conversationId];
      const next: TuiAgentState = {
        conversationId,
        providerId: patch.providerId ?? previous?.providerId,
        status: patch.status ?? previous?.status ?? 'idle',
        source: patch.source ?? previous?.source,
        notificationType: patch.notificationType,
        title: patch.title,
        message: patch.message,
        lastAssistantMessage: patch.lastAssistantMessage,
        updatedAt: this.now(),
      };

      if (
        previous &&
        previous.providerId === next.providerId &&
        previous.status === next.status &&
        previous.source === next.source &&
        previous.notificationType === next.notificationType &&
        previous.title === next.title &&
        previous.message === next.message &&
        previous.lastAssistantMessage === next.lastAssistantMessage
      ) {
        return;
      }

      draft[conversationId] = next;
      changedState = next;
    });
    if (changedState) this.onAgentStateChanged?.(conversationId, changedState);
  }
}
