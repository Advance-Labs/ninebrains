import { describe, expect, it, vi } from 'vitest';
import { handlePush, respond } from './handlers';

function deps(deviceToken: string | null = 'token-1') {
  const order: string[] = [];
  const show = vi.fn(async (_title: string, _options: NotificationOptions) => {
    order.push('show');
  });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    order.push('ack');
    return new Response(null, { status: 204 });
  });
  return { order, show, fetch, deviceToken: async () => deviceToken };
}

const FIXED = /^Ninebrains: (\d+ item\(s\) need you|digest ready|weekly check)$/;

describe('push', () => {
  it.each<[unknown, string]>([
    [{ v: 1, kind: 'needs_you', count: 3, ref: 'req-1' }, 'Ninebrains: 3 item(s) need you'],
    [{ v: 1, kind: 'digest', count: 0, ref: null }, 'Ninebrains: digest ready'],
    [{ v: 1, kind: 'test', count: 0, ref: 't-1' }, 'Ninebrains: weekly check'],
  ])('shows the fixed text for %o', async (payload, title) => {
    const d = deps();
    await handlePush(payload, d);
    expect(d.show.mock.calls[0]![0]).toBe(title);
  });

  it.each<unknown>([
    null,
    'secret repo name',
    { v: 1, kind: 'needs_you', count: -1, ref: null },
    { v: 1, kind: 'needs_you', count: '<img>', ref: null },
    { v: 1, kind: 'other', count: 1, ref: null, title: 'attacker text' },
  ])('never shows anything but a fixed string for %o, and always shows one', async (payload) => {
    const d = deps();
    await handlePush(payload, d);
    const [title, options] = d.show.mock.calls[0]!;
    expect(title).toMatch(FIXED);
    expect(Object.keys(options).sort()).toEqual(['icon', 'tag']);
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('shows the test notification before acking it, without the payload', async () => {
    const d = deps();
    await handlePush({ v: 1, kind: 'test', count: 0, ref: 't-1' }, d);
    expect(d.order).toEqual(['show', 'ack']);
    const [url, init] = d.fetch.mock.calls[0]!;
    expect(url).toBe('/push-ack');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ deviceToken: 'token-1', ref: 't-1' });
  });

  it('collapses by kind', async () => {
    const d = deps();
    await handlePush({ v: 1, kind: 'needs_you', count: 1, ref: null }, d);
    await handlePush({ v: 1, kind: 'needs_you', count: 2, ref: null }, d);
    expect(d.show.mock.calls[0]![1].tag).toBe(d.show.mock.calls[1]![1].tag);
  });
});

describe('app shell', () => {
  const shell = new Response('shell');
  const cache = {
    match: async (key: Request | string) => (key === '/index.html' ? shell.clone() : undefined),
  };
  const request = (mode: string, url = 'https://h.test/needs-you') =>
    ({ mode, url, method: 'GET' }) as Request;

  it('serves the cached shell for a navigation when the host is down or has no such page', async () => {
    const down = async () => Promise.reject(new TypeError('offline'));
    expect(await (await respond(request('navigate'), cache, down)).text()).toBe('shell');
    const missing = async () => new Response('', { status: 404 });
    expect(await (await respond(request('navigate'), cache, missing)).text()).toBe('shell');
  });

  it('goes to the network first for a navigation and for anything not cached', async () => {
    const up = async () => new Response('fresh');
    expect(await (await respond(request('navigate'), cache, up)).text()).toBe('fresh');
    expect(await (await respond(request('cors'), cache, up)).text()).toBe('fresh');
  });

  it('serves a cached asset when the host answers with an error', async () => {
    const asset = 'https://h.test/assets/app.js';
    const assets = { match: async () => new Response('cached') };
    const bad = async () => new Response('', { status: 502 });
    expect(await (await respond(request('cors', asset), assets, bad)).text()).toBe('cached');
    expect((await respond(request('cors', asset), cache, bad)).status).toBe(502);
  });
});
