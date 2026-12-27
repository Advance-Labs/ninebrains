/**
 * P-03: the Slack source, by plain Web API polling (S0-a, A4: an internal app's bot token reads its
 * DMs and channels unthrottled). DMs to the bot, and mentions of the bot or of Lucas in the
 * configured channels; every channel message only when `dmsAndMentionsOnly` is off.
 *
 * Bot scopes: `channels:history`, `groups:history`, `im:history`, and `im:read` to list the DMs.
 */
import { z } from 'zod';
import type { FactoryEvent } from '../../api/events';
import type { MonitorConfig } from '../../api/monitor';
import type { SecretStore } from '../../api/ports';
import {
  MAX_TEXT,
  OVERLAP_MS,
  requestJson,
  retryAfter,
  SourceFailure,
  type PollContext,
  type SourcePoll,
} from './source';

const API = 'https://slack.com/api';
/**
 * History returns thread parents only, so replies are found through parents this recent.
 * ponytail: a reply to an older thread is missed. The Events API over Socket Mode sees them all.
 */
const THREAD_WINDOW_S = 7 * 24 * 3600;
/** When the DM list was last read: a DM opened since then is read from here, not from now. */
const DMS = 'dms';

const AUTH_ERRORS = [
  'account_inactive',
  'invalid_auth',
  'not_authed',
  'token_expired',
  'token_revoked',
];
const TRANSIENT_ERRORS = [
  'fatal_error',
  'internal_error',
  'request_timeout',
  'service_unavailable',
];
const HUMAN_SUBTYPES = ['file_share', 'me_message', 'thread_broadcast'];

const replySchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const identitySchema = z.object({ url: z.string(), user_id: z.string(), bot_id: z.string() });
const dmsSchema = z.object({ channels: z.array(z.object({ id: z.string() })) });
const ts = z.string().regex(/^\d+\.\d+$/);
const messagesSchema = z.object({
  messages: z.array(
    z.object({
      ts,
      subtype: z.string().optional(),
      user: z.string().optional(),
      bot_id: z.string().optional(),
      text: z.string().default(''),
      thread_ts: ts.optional(),
      latest_reply: ts.optional(),
    })
  ),
});
type Message = z.infer<typeof messagesSchema>['messages'][number];
type Identity = z.infer<typeof identitySchema>;

const toTs = (ms: number) => (ms / 1000).toFixed(6);

export function createSlackSource({
  secrets,
  fetch: request = fetch,
}: {
  secrets: SecretStore;
  fetch?: typeof fetch;
}) {
  let known: { token: string; identity: Identity } | null = null;

  return async function pollSlack(
    config: MonitorConfig,
    { cursors, now, signal }: PollContext
  ): Promise<SourcePoll> {
    const { channels = [], dmsAndMentionsOnly = true, user } = config.slack ?? {};
    const result: SourcePoll = {
      enabled: true,
      events: [],
      proposals: [],
      cursors: {},
      error: null,
      retryAt: null,
    };
    for (const [key, value] of Object.entries(cursors)) {
      if (key === DMS || key.startsWith('D')) result.cursors[key] = value;
    }
    for (const id of channels) result.cursors[id] = cursors[id] ?? toTs(now);
    result.cursors[DMS] ??= toTs(now);

    const secret = await secrets.get('slack-bot-token');
    if (!secret.success) {
      // Slack is optional.
      if (secret.error === 'missing') return { ...result, enabled: false };
      return { ...result, error: 'config' };
    }
    const token = secret.data;
    // Any other prefix is a person's or an app's token: never sent, not even to read.
    if (!token.startsWith('xoxb-')) return { ...result, error: 'config' };

    async function call<T extends z.ZodType>(
      method: string,
      params: Record<string, string>,
      schema: T
    ) {
      const reply = await requestJson(request, `${API}/${method}?${new URLSearchParams(params)}`, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
      const head = replySchema.safeParse(reply.body);
      const code = head.success ? head.data.error : undefined;
      if (reply.status === 429 || code === 'ratelimited') {
        throw new SourceFailure('rate_limited', retryAfter(reply.headers, now));
      }
      if (reply.status >= 500 || !head.success) throw new SourceFailure('network');
      if (!head.data.ok) {
        if (code && AUTH_ERRORS.includes(code)) throw new SourceFailure('auth_expired');
        throw new SourceFailure(code && TRANSIENT_ERRORS.includes(code) ? 'network' : 'config');
      }
      const data = schema.safeParse(reply.body);
      if (!data.success) throw new SourceFailure('network');
      return { data: data.data, next: head.data.response_metadata?.next_cursor || null };
    }

    async function callAll<T extends z.ZodType>(
      method: string,
      params: Record<string, string>,
      schema: T
    ) {
      const pages: z.infer<T>[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page: { data: z.infer<T>; next: string | null } = await call(
          method,
          cursor ? { ...params, cursor } : params,
          schema
        );
        pages.push(page.data);
        if (!page.next || page.next === cursor) return pages;
        cursor = page.next;
      }
    }

    async function identify(): Promise<Identity> {
      if (known?.token !== token) {
        known = { token, identity: (await call('auth.test', {}, identitySchema)).data };
      }
      return known.identity;
    }

    function toEvent(me: Identity, channel: string, isDm: boolean, m: Message) {
      const human = !m.bot_id && (!m.subtype || HUMAN_SUBTYPES.includes(m.subtype));
      if (!human || !m.user || m.user === me.user_id) return null;
      const mentioned = [...m.text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].some(
        ([, id]) => id === me.user_id || (user !== undefined && id === user)
      );
      if (!isDm && !mentioned && dmsAndMentionsOnly) return null;
      const externalId = `${channel}:${m.ts}`;
      const thread = m.thread_ts ?? m.ts;
      const inThread = thread === m.ts ? '' : `?thread_ts=${thread}&cid=${channel}`;
      return {
        id: `slack:${externalId}:${m.ts}`,
        source: 'slack',
        kind: isDm ? 'dm' : mentioned ? 'mention' : 'message',
        externalId,
        url: `${me.url.replace(/\/+$/, '')}/archives/${channel}/p${m.ts.replace('.', '')}${inThread}`,
        actor: m.user,
        container: channel,
        thread,
        untrustedText: m.text.slice(0, MAX_TEXT),
        occurredAt: Math.floor(Number(m.ts) * 1000),
      } satisfies FactoryEvent;
    }

    async function readChannel(me: Identity, channel: string, isDm: boolean) {
      const cursor = result.cursors[channel]!;
      const from = Number(cursor) - OVERLAP_MS / 1000;
      const isNew = (at: string | undefined) => at !== undefined && Number(at) > from;
      const history = await callAll(
        'conversations.history',
        { channel, oldest: (Number(cursor) - THREAD_WINDOW_S).toFixed(6), limit: '999' },
        messagesSchema
      );
      let newest = cursor;
      const fresh = new Map<string, Message>(); // a broadcast reply is in both lists
      for (const message of history.flatMap((page) => page.messages)) {
        for (const at of [message.ts, message.latest_reply]) {
          if (at !== undefined && Number(at) > Number(newest)) newest = at;
        }
        if (isNew(message.ts)) fresh.set(message.ts, message);
        if (!isNew(message.latest_reply)) continue;
        const replies = await callAll(
          'conversations.replies',
          { channel, ts: message.ts, oldest: from.toFixed(6), limit: '200' },
          messagesSchema
        );
        for (const reply of replies.flatMap((page) => page.messages)) {
          if (isNew(reply.ts)) fresh.set(reply.ts, reply);
        }
      }
      for (const message of fresh.values()) {
        const event = toEvent(me, channel, isDm, message);
        if (event) result.events.push(event);
      }
      result.cursors[channel] = newest;
    }

    /** A wrong channel or missing scope leaves the others readable; anything else stops the poll. */
    async function attempt(read: () => Promise<void>) {
      try {
        await read();
      } catch (error) {
        if (!(error instanceof SourceFailure) || error.kind !== 'config') throw error;
        result.error = 'config';
      }
    }

    try {
      const me = await identify();
      const dms: string[] = [];
      await attempt(async () => {
        const pages = await callAll('conversations.list', { types: 'im', limit: '200' }, dmsSchema);
        dms.push(...pages.flatMap((page) => page.channels.map((channel) => channel.id)));
        for (const id of dms) result.cursors[id] ??= result.cursors[DMS]!;
        result.cursors[DMS] = toTs(now);
      });
      // ponytail: one call per DM and channel, each poll. Past about 50 of them Slack's per-minute
      // limit stops every poll at the same place; read them in turns if that ever happens.
      for (const id of dms) await attempt(() => readChannel(me, id, true));
      for (const id of channels) await attempt(() => readChannel(me, id, false));
    } catch (error) {
      if (!(error instanceof SourceFailure)) throw error;
      result.error = error.kind;
      result.retryAt = error.retryAt;
    }
    return result;
  };
}
