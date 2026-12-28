/** A local GitHub for the monitor's tests: real HTTP, scripted replies, no network. */
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}
export interface FakeRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export async function startFakeGitHub() {
  const requests: FakeRequest[] = [];
  /** By path without its query. */
  const replies = new Map<string, FakeReply | ((request: FakeRequest) => FakeReply)>();
  const etags = new Map<string, string>();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = { method: req.method!, path: req.url!, headers: req.headers, body };
    requests.push(request);
    const path = request.path.split('?')[0]!;
    const scripted = replies.get(path);
    const reply = typeof scripted === 'function' ? scripted(request) : scripted;
    const etag = etags.get(path);
    const { status = reply ? 200 : 404, headers = {}, body: data = {} } = reply ?? {};
    if (status === 200 && etag && req.headers['if-none-match'] === etag) {
      return res.writeHead(304, { etag, ...headers }).end();
    }
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(etag && { etag }),
      ...headers,
    });
    res.end(JSON.stringify(data));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    requests,
    paths: () => requests.map((r) => r.path.split('?')[0]!),
    count: (path: string) => requests.filter((r) => r.path.split('?')[0] === path).length,
    reply(path: string, reply: FakeReply | ((request: FakeRequest) => FakeReply), etag?: string) {
      replies.set(path, reply);
      if (etag) etags.set(path, etag);
      else etags.delete(path);
    },
    /** Sends api.github.com here and refuses every other host. */
    fetch: ((url, init) => {
      const target = new URL(String(url));
      if (target.origin !== 'https://api.github.com')
        throw new Error(`unexpected ${target.origin}`);
      return fetch(`${origin}${target.pathname}${target.search}`, init);
    }) as typeof fetch,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
