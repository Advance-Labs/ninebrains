/**
 * The send-identity check (SEC-54, R3-5): Slack and Linear may send only as a bot. A token of the
 * wrong kind turns that source's sending off and raises one `host` escalation, retracted once a
 * check reads a bot again. An identity that cannot be read also turns sending off and leaves the
 * escalation as it is; the source itself reports why. GitHub needs no check: the
 * only GitHub credential on the host mints installation tokens.
 */
import type { EscalationInput } from '../../api/escalations';
import type { MonitorConfig } from '../../api/monitor';
import type { SecretStore } from '../../api/ports';

export type SendSource = 'slack' | 'linear';
export type Identity = 'bot' | 'mismatch' | 'unverified';

export interface SendIdentityDeps {
  secrets: SecretStore;
  publish(input: EscalationInput): Promise<unknown>;
  /** Retracts the live escalation with this dedupe key, if there is one. */
  retract(dedupeKey: string, reason: 'resolved'): Promise<unknown>;
  fetch?: typeof fetch;
}

const LINEAR_SCOPES = 'comments:create read';

/**
 * `linear-api-key` holds Linear's token response, `{"access_token", "scope"}`: Linear has no query
 * for a token's scopes. A bare token has unknown scopes, so it can read but never send.
 */
export function parseLinearSecret(value: string): { token: string; scopes: string[] | null } {
  try {
    const parsed = JSON.parse(value) as { access_token?: unknown; scope?: unknown };
    if (typeof parsed.access_token === 'string') {
      const scope = Array.isArray(parsed.scope) ? parsed.scope.join(' ') : parsed.scope;
      const scopes = typeof scope === 'string' ? scope.split(/[\s,]+/).filter(Boolean) : null;
      return { token: parsed.access_token, scopes };
    }
  } catch {
    // not JSON: a bare token
  }
  return { token: value, scopes: null };
}

/**
 * The token to send with, or null when the secret's own shape shows that it is not a bot's. `send`
 * (P-05) asks again, because the file can be replaced after the check below.
 */
export function sendToken(source: SendSource, secret: string): string | null {
  if (source === 'slack') return secret.startsWith('xoxb-') ? secret : null;
  const { token, scopes } = parseLinearSecret(secret);
  return scopes && [...new Set(scopes)].sort().join(' ') === LINEAR_SCOPES ? token : null;
}

async function postJson(request: typeof fetch, url: string, token: string, body: object) {
  const response = await request(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`identity check: HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

async function slackIdentity(request: typeof fetch, secret: string): Promise<Identity> {
  const token = sendToken('slack', secret);
  if (token === null) return 'mismatch';
  const reply = await postJson(request, 'https://slack.com/api/auth.test', token, {});
  if (reply['ok'] !== true) return 'unverified';
  return typeof reply['bot_id'] === 'string' ? 'bot' : 'mismatch';
}

async function linearIdentity(
  request: typeof fetch,
  secret: string,
  userName: string | null
): Promise<Identity> {
  const token = sendToken('linear', secret);
  if (token === null) return 'mismatch';
  const reply = await postJson(request, 'https://api.linear.app/graphql', token, {
    query: 'query { viewer { app name displayName } }',
  });
  const viewer = (reply['data'] as { viewer?: Record<string, unknown> } | undefined)?.viewer;
  if (!viewer) return 'unverified';
  const user = userName?.toLowerCase();
  const isUser = [viewer['name'], viewer['displayName']].some(
    (name) => user !== undefined && String(name).toLowerCase() === user
  );
  return viewer['app'] === true && !isUser ? 'bot' : 'mismatch';
}

/** Run at start and on every config change. Returns the config that may be used. */
export async function checkSendIdentities(
  config: MonitorConfig,
  { secrets, publish, retract, fetch: request = fetch }: SendIdentityDeps
): Promise<{ config: MonitorConfig; identities: Partial<Record<SendSource, Identity>> }> {
  /** Configured sources only. */
  const identities: Partial<Record<SendSource, Identity>> = {};

  async function verify(source: SendSource): Promise<boolean> {
    if (!config[source]) return false;
    const secret = await secrets.get(source === 'slack' ? 'slack-bot-token' : 'linear-api-key');
    let identity: Identity = 'unverified';
    try {
      if (secret.success) {
        identity =
          source === 'slack'
            ? await slackIdentity(request, secret.data)
            : await linearIdentity(
                request,
                secret.data,
                config.linear?.user ?? config.github?.user ?? null
              );
      }
    } catch {
      // stays unverified
    }
    identities[source] = identity;
    const key = `send-identity:${source}`;
    if (identity === 'bot') await retract(`host:${key}`, 'resolved');
    if (identity === 'mismatch') {
      await publish({
        kind: 'host',
        title: `Sending is off for ${source === 'slack' ? 'Slack' : 'Linear'}`,
        body:
          source === 'slack'
            ? 'The Slack token is not a bot token. Replace `slack-bot-token` with an `xoxb-` token.'
            : 'The Linear token is not an app actor with exactly `read` and `comments:create`. ' +
              "Replace `linear-api-key` with the app's token response.",
        untrustedText: null,
        subject: { projectId: null, taskId: null, jobId: null, conversationId: null, url: null },
        bound: { type: 'subject', key },
        recommended: null,
        dedupeKey: `host:${key}`,
      });
    }
    return identity === 'bot';
  }

  const gate = <T extends { sendAllowed: boolean }>(value: T | null, verified: boolean) =>
    value && { ...value, sendAllowed: value.sendAllowed && verified };

  const linear = gate(config.linear, await verify('linear'));
  const slack = gate(config.slack, await verify('slack'));
  return { config: { github: config.github, linear, slack }, identities };
}
