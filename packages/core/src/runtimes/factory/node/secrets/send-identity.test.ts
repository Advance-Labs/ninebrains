import { describe, expect, it, vi } from 'vitest';
import { createInMemoryEscalations } from '../../api/fakes/escalations';
import { createFakeAuditLog, createFakeSecretStore } from '../../api/fakes/ports';
import type { MonitorConfig } from '../../api/monitor';
import { checkSendIdentities } from './send-identity';

// Built by concatenation so no scanner reads them as tokens.
const botToken = ['xoxb', 'fixture'].join('-');
const userToken = ['xoxp', 'fixture'].join('-');
const linearSecret = (scope: string) => JSON.stringify({ access_token: 'fixture', scope });
const goodScope = 'read comments:create';
const app = { app: true, name: 'Sentinel', displayName: 'sentinel' };

const config: MonitorConfig = {
  github: { orgs: ['acme'], user: 'lucas', sendAllowed: true },
  linear: { teams: ['ADV'], sendAllowed: true },
  slack: { channels: [], dmsAndMentionsOnly: true, sendAllowed: true },
};

async function run(options: {
  slack?: string;
  linear?: string;
  botId?: string | null;
  viewer?: object;
  config?: MonitorConfig;
  offline?: boolean;
}) {
  const secrets = createFakeSecretStore();
  await secrets.set('slack-bot-token', options.slack ?? botToken);
  await secrets.set('linear-api-key', options.linear ?? linearSecret(goodScope));
  const fetch = vi.fn(async (url: string | URL | Request) => {
    if (options.offline) throw new Error('offline');
    if (String(url).includes('slack.com')) {
      const botId = options.botId === undefined ? 'B1' : options.botId;
      return Response.json({ ok: true, ...(botId === null ? {} : { bot_id: botId }) });
    }
    return Response.json({ data: { viewer: options.viewer ?? app } });
  });
  const escalations = createInMemoryEscalations({
    clock: { now: () => 0, schedule: () => ({ dispose() {} }) } as never,
    config: { stateDir: '' },
    audit: createFakeAuditLog(),
    onDigest: () => {},
  });
  const check = () =>
    checkSendIdentities(options.config ?? config, {
      secrets,
      fetch,
      publish: (input) => escalations.publish({ role: 'host', deviceId: null }, input),
      retract: async (dedupeKey, reason) => {
        for (const e of escalations.list()) {
          if (e.dedupeKey === dedupeKey) escalations.retract(null, e.id, reason);
        }
      },
    });
  const result = await check();
  await check(); // a config change checks again and raises nothing new
  return {
    result,
    escalations: escalations.list(),
    fetch,
    check,
    secrets,
    options,
    list: () => escalations.list(),
  };
}

describe('send identity check', () => {
  it('keeps sending on for a Slack bot and a Linear app actor with exactly two scopes', async () => {
    const { result, escalations } = await run({});
    expect(result.config).toEqual(config);
    expect(result.identities).toEqual({ slack: 'bot', linear: 'bot' });
    expect(escalations).toEqual([]);
  });

  it.each([
    ['slack', 'an xoxp- token', { slack: userToken }],
    ['slack', 'a token without a bot_id', { botId: null }],
    ['linear', 'extra scopes', { linear: linearSecret(`${goodScope} write`) }],
    ['linear', 'a missing scope', { linear: linearSecret('read') }],
    ['linear', 'a bare token, scopes unknown', { linear: 'fixture' }],
    ['linear', 'a user viewer', { viewer: { ...app, app: false } }],
    ['linear', 'a viewer named like Lucas', { viewer: { ...app, displayName: 'Lucas' } }],
  ] as const)('turns %s sending off for %s and raises one host escalation', async (...args) => {
    const [source, , options] = args;
    const { result, escalations } = await run(options);
    expect(result.config[source]?.sendAllowed).toBe(false);
    expect(result.identities[source]).toBe('mismatch');
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({
      kind: 'host',
      dedupeKey: `host:send-identity:${source}`,
    });
    expect(JSON.stringify(escalations)).not.toContain('fixture');
  });

  it.each([
    ['a different GitHub login', config.github],
    ['no GitHub source', null],
  ])('knows Lucas by `linear.user` with %s', async (_name, github) => {
    const linear = { teams: ['ADV'], user: 'Lucas K', sendAllowed: true };
    const { result } = await run({
      config: { ...config, github, linear },
      viewer: { ...app, displayName: 'lucas k' },
    });
    expect(result.identities.linear).toBe('mismatch');
    expect(result.config.linear?.sendAllowed).toBe(false);
  });

  it('never sends an xoxp- token anywhere', async () => {
    const { fetch } = await run({ slack: userToken });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('slack.com'))).toEqual([]);
  });

  it('turns sending off without an escalation when the identity cannot be read', async () => {
    const { result, escalations } = await run({ offline: true });
    expect(result.config.slack?.sendAllowed).toBe(false);
    expect(result.config.linear?.sendAllowed).toBe(false);
    expect(result.identities).toEqual({ slack: 'unverified', linear: 'unverified' });
    expect(escalations).toEqual([]);
  });

  it('retracts the escalation as resolved once a good token is in place', async () => {
    const { check, secrets, list } = await run({ slack: userToken });
    await secrets.set('slack-bot-token', botToken);
    expect((await check()).identities.slack).toBe('bot');
    expect(list()).toMatchObject([{ state: 'retracted', retractReason: 'resolved' }]);
  });

  it('keeps the escalation open while the recheck is offline', async () => {
    const { check, secrets, options, list } = await run({ slack: userToken });
    await secrets.set('slack-bot-token', botToken);
    options.offline = true;
    expect((await check()).identities.slack).toBe('unverified');
    expect(list()).toMatchObject([{ state: 'open' }]);
  });
});
