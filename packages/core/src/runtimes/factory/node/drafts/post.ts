/** The one request a send makes, per source, with the identity of design §4. */
import type { BoundPayload } from '../../api/escalations';
import type { GitHubAppTokenMinter, SecretStore } from '../../api/ports';
import { sendToken } from '../secrets/send-identity';

export type DraftTarget = Extract<BoundPayload, { type: 'draft' }>['target'];

export interface Post {
  url: string;
  headers: Record<string, string>;
  body: object;
  /** Slack and Linear answer 200 to a request they refused. */
  accepted(status: number, body: unknown): boolean;
}

const LINEAR_COMMENT = `mutation SentinelReply($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) { success }
}`;

/** Null when the host has no credential that may send there. */
export async function preparePost(
  { source, container, thread }: DraftTarget,
  text: string,
  { secrets, tokenMinter }: { secrets: SecretStore; tokenMinter: GitHubAppTokenMinter }
): Promise<Post | null> {
  if (source === 'github') {
    const minted = await tokenMinter.mint(container, { issues: 'write' });
    if (!minted.success) return null;
    return {
      url: `https://api.github.com/repos/${container}/issues/${thread}/comments`,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${minted.data.token}`,
        'user-agent': 'ninebrains-sentinel',
        'x-github-api-version': '2022-11-28',
      },
      body: { body: text },
      accepted: (status) => status === 201,
    };
  }
  const secret = await secrets.get(source === 'slack' ? 'slack-bot-token' : 'linear-api-key');
  // The file may have been replaced since the identity check.
  const token = secret.success ? sendToken(source, secret.data) : null;
  if (token === null) return null;
  const headers = { authorization: `Bearer ${token}` };
  if (source === 'slack') {
    return {
      url: 'https://slack.com/api/chat.postMessage',
      headers,
      // No unfurl: Slack would fetch a link that outside text may have chosen.
      body: {
        channel: container,
        thread_ts: thread,
        text,
        unfurl_links: false,
        unfurl_media: false,
      },
      accepted: (status, body) => status === 200 && (body as { ok?: unknown } | null)?.ok === true,
    };
  }
  return {
    url: 'https://api.linear.app/graphql',
    headers,
    body: { query: LINEAR_COMMENT, variables: { issueId: thread, body: text } },
    accepted: (_status, body) =>
      (body as { data?: { commentCreate?: { success?: unknown } } } | null)?.data?.commentCreate
        ?.success === true,
  };
}
