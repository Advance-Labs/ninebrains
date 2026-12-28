/**
 * The desktop's only escalation producer (software-factory E-03). It offers this computer's pending
 * ACP permissions to the phone, tells the phone about attended terminal prompts, and applies a
 * phone's verdict once it has checked it itself: the host only relays, and is not trusted.
 *
 * Every pass compares what is pending here with what was published, so there is no outbox. The
 * in-app band never depends on any of this: expiry and every refusal end only the phone's offer.
 */
import type { AcpPermissionBound, AcpPermissionOption } from '@emdash/core/runtimes/acp/api';
import {
  bindingHash,
  ESCALATION_KINDS,
  type EscalationInput,
  type EscalationPublisher,
  type Verdict,
} from '@emdash/core/runtimes/factory/api';
import {
  verifyPhoneVerdict,
  type WebAuthnCredential,
} from '@emdash/core/runtimes/factory/api/webauthn';
import type { Clock } from '@emdash/shared/scheduling';
import { startPoller, type Poller } from './poller';
import type { VerdictRecords } from './verdict-records';

/** How long an answer in the app may stay open on the phone. */
export const ESCALATION_BRIDGE_TICK_MS = 2_000;

export type EscalationSession = {
  conversationId: string;
  taskId: string;
  projectId: string;
  taskName: string;
};

export type PendingPermission = EscalationSession & {
  requestId: string;
  options: AcpPermissionOption[];
  /** Without it the phone could not see what it approves, so it is not offered. */
  bound?: AcpPermissionBound;
};

export type EscalationBridgeDeps = {
  publisher: EscalationPublisher;
  /** The gateway's host name. */
  rpId: string;
  /** Pinned here by a person; what the host says about a phone's key is not used. */
  pinnedPhone(
    deviceId: string
  ): Promise<{ deviceId: string; credential: WebAuthnCredential } | null>;
  records: VerdictRecords;
  /** Local ACP sessions. Throws when they cannot be read, which is not "none". */
  permissions(): Promise<PendingPermission[]>;
  /** Attended terminal sessions waiting on a permission prompt or an elicitation dialog. */
  questions(): Promise<EscalationSession[]>;
  /** False when the request was no longer pending. */
  resolvePermission(conversationId: string, requestId: string, optionId: string): Promise<boolean>;
  clock: Clock;
  onError(error: unknown): void;
};

type Wanted = {
  input: EscalationInput;
  /** ACP's request; null for a question. */
  requestId: string | null;
  permission: (PendingPermission & { answers: Record<string, string> }) | null;
};

type Offer = Wanted & {
  id: string;
  revision: number;
  hash: string;
  /** This desktop's clock. */
  deadline: number;
  /** The phone's part is over. It is not offered again while the same thing is pending. */
  done: boolean;
  /** False after a reconnect: the host may have forgotten it. */
  published: boolean;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class EscalationBridge {
  private readonly offers = new Map<string, Offer>();
  /** Verdicts the host has not been answered yet, by escalation id. */
  private readonly inbox = new Map<string, Verdict>();
  private poller: Poller | undefined;

  constructor(private readonly deps: EscalationBridgeDeps) {}

  start(): () => void {
    const { publisher, clock, onError } = this.deps;
    const poller = startPoller({
      task: () => this.pass(),
      everyMs: ESCALATION_BRIDGE_TICK_MS,
      clock,
      onError,
    });
    this.poller = poller;
    const unsubscribe = publisher.onVerdict((verdict) => {
      this.inbox.set(verdict.id, verdict);
      poller.wake();
    });
    return () => {
      unsubscribe();
      poller.dispose();
    };
  }

  wake(): void {
    this.poller?.wake();
  }

  /** After a reconnect. Publishing the same thing again is deduplicated by the host. */
  republish(): void {
    for (const offer of this.offers.values()) offer.published = false;
    this.wake();
  }

  private async pass(): Promise<void> {
    const wanted = await this.wanted();
    // Answers to what was published come before publishing anything over it.
    const failed = await this.answer((verdict) => this.offerOf(verdict) !== undefined);
    await this.reconcile(wanted);
    failed.push(...(await this.answer(() => true)));
    if (failed.length > 0) throw failed[0];
  }

  private offerOf(verdict: Verdict): Offer | undefined {
    return [...this.offers.values()].find((offer) => offer.id === verdict.id);
  }

  private async wanted(): Promise<Map<string, Wanted>> {
    const wanted = new Map<string, Wanted>();
    const add = (
      kind: 'permission' | 'question',
      session: EscalationSession,
      subject: string,
      rest: Pick<EscalationInput, 'title' | 'body' | 'bound'> & Omit<Wanted, 'input'>
    ) => {
      const { title, body, bound, ...own } = rest;
      const { projectId, taskId, conversationId } = session;
      const dedupeKey = `${kind}:session:${subject}`;
      wanted.set(dedupeKey, {
        ...own,
        input: {
          kind,
          title: title.slice(0, 80),
          body,
          untrustedText: null,
          subject: { projectId, taskId, jobId: null, conversationId, url: null },
          bound,
          recommended: null,
          dedupeKey,
        },
      });
    };

    for (const permission of await this.deps.permissions()) {
      const { bound, options, conversationId, taskName, requestId } = permission;
      const allow = options.filter((option) => option.kind === 'allow_once');
      const deny = options.filter((option) => option.kind === 'reject_once');
      // `Allow once` must mean exactly that, so a request with other choices stays in the app.
      if (!bound || allow.length !== 1 || deny.length !== 1) continue;
      const answers = { 'allow-once': allow[0]!.optionId, deny: deny[0]!.optionId };
      add('permission', permission, `${conversationId}:${bound.toolCallId}`, {
        title: `Permission: ${taskName}`,
        body: 'An agent on your computer asks to run this tool. You can also answer in the app.',
        bound,
        requestId,
        permission: { ...permission, answers },
      });
    }
    for (const question of await this.deps.questions()) {
      const { conversationId, taskName } = question;
      add('question', question, conversationId, {
        title: `Waiting: ${taskName}`,
        body: 'An agent on your computer waits for you. Answer it there.',
        bound: { type: 'subject', key: `session:${conversationId}` },
        requestId: null,
        permission: null,
      });
    }
    return wanted;
  }

  private async reconcile(wanted: Map<string, Wanted>): Promise<void> {
    const { publisher, records, clock } = this.deps;
    for (const [key, offer] of this.offers) {
      const want = wanted.get(key);
      if (want && want.requestId === offer.requestId) continue;
      // A changed payload is published over the old one: the host raises `revision` and drops answers.
      if (want && !offer.done && !same(want.input.bound, offer.input.bound)) continue;
      if (!offer.done) await publisher.retract(offer.id, want ? 'superseded' : 'resolved');
      this.offers.delete(key);
    }

    for (const [key, want] of wanted) {
      const offered = this.offers.get(key);
      const known = offered?.requestId === want.requestId ? offered : undefined;
      if (known && clock.now() >= known.deadline) known.done = true;
      if (known?.done || known?.published) continue;
      const deadline = known?.deadline ?? clock.now() + ESCALATION_KINDS[want.input.kind].ttlMs;
      const hash = await bindingHash(want.input.bound);
      const result = await publisher.publish(want.input);
      if (!result.success && result.error === 'unavailable') {
        throw new Error('the factory did not take an escalation');
      }
      const { id, revision } = result.success ? result.data : { id: '', revision: 0 };
      const offer = { ...want, id, revision, hash, deadline, done: !result.success };
      if (result.success) {
        const record = await records.get(id);
        const older = record !== null && revision < record.revision;
        if (!older) await records.put(id, { acted: record?.acted ?? [], revision });
        // A host that counts backwards could make an old verdict fit again.
        offer.done = older;
      }
      this.offers.set(key, { ...offer, published: true });
      if (offer.done) this.deps.onError(new Error(`escalation not offered: ${want.input.kind}`));
    }
  }

  /** A verdict that fails stays in the inbox and holds up no other. */
  private async answer(which: (verdict: Verdict) => boolean): Promise<unknown[]> {
    const failed: unknown[] = [];
    for (const verdict of [...this.inbox.values()].filter(which)) {
      try {
        await this.deps.publisher.settle(
          verdict.id,
          await this.decide(verdict, this.offerOf(verdict))
        );
        if (this.inbox.get(verdict.id) === verdict) this.inbox.delete(verdict.id);
      } catch (error) {
        failed.push(error);
      }
    }
    return failed;
  }

  private async decide(
    verdict: Verdict,
    offer: Offer | undefined
  ): Promise<'applied' | 'stale' | 'expired'> {
    const { records, pinnedPhone, rpId, clock } = this.deps;
    const { binding } = verdict;
    if (verdict.expired) {
      if (offer) offer.done = true;
      return 'expired';
    }
    const record = await records.get(verdict.id);
    const acted = record?.acted.find(({ nonce }) => nonce === binding?.nonce);
    if (acted) return acted.outcome ?? 'stale';
    if (!offer) return 'stale';
    if (clock.now() >= offer.deadline) {
      offer.done = true;
      return 'expired';
    }
    if (offer.done || !record || !binding) return 'stale';
    // The host still reports the answer to a payload that was published over.
    if (binding.revision < Math.max(offer.revision, record.revision)) return 'stale';

    // From here the phone's offer is over, whatever the answer was worth.
    const pinned = await pinnedPhone(binding.deviceId);
    const { id, hash, revision, permission } = offer;
    const published = { id, kind: offer.input.kind, bindingHash: hash, revision };
    const trusted = pinned && (await verifyPhoneVerdict({ verdict, published, pinned, rpId }));
    const optionId = trusted && permission?.answers[binding.choiceId];
    const stillAsked =
      optionId &&
      (await this.deps.permissions()).some(
        (now) =>
          now.conversationId === permission.conversationId &&
          now.requestId === permission.requestId &&
          same(now.bound, permission.bound)
      );
    if (!stillAsked) {
      offer.done = true;
      return 'stale';
    }

    // Recorded before acting: after a crash in between, the nonce is spent and nothing runs twice.
    const spent = (outcome: 'applied' | 'stale' | null) =>
      records.put(id, {
        ...record,
        acted: [...record.acted, { nonce: binding.nonce, outcome }],
      });
    await spent(null);
    offer.done = true;
    const { conversationId, requestId } = permission;
    const applied = await this.deps
      .resolvePermission(conversationId, requestId, optionId)
      .catch((error: unknown) => {
        this.deps.onError(error);
        return false;
      });
    const outcome = applied ? 'applied' : 'stale';
    // Unrecorded, a repeat of this verdict is answered `stale`; it still does nothing.
    await spent(outcome).catch((error: unknown) => this.deps.onError(error));
    return outcome;
  }
}
