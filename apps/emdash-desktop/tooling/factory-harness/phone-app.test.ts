/**
 * The phone of F9, F12 and F20: the built app, served by the real gateway over TLS to Chromium,
 * with Chromium's own passkeys. Local only, like the `browser` project: CI has no browser.
 */
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { resolve } from 'node:path';
import type { EscalationInput } from '@emdash/core/runtimes/factory/api';
import { chromium, type Browser, type Page } from 'playwright';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairPhone } from '@core/features/machines/node/factory-identity/pairing';
import {
  HOST,
  jobRow,
  ORIGIN,
  permissionInput,
  startHostWorld,
  type HostWorld,
} from './host-world';

const mobile = resolve(import.meta.dirname, '../../../mobile');
const skip = Boolean(process.env.CI) && process.env.EMDASH_TEST_BROWSER !== '1';

let world: HostWorld;
let mac: Awaited<ReturnType<HostWorld['desktop']>>;
let browser: Browser;
let page: Page;
/** Every request that did not go to the host. */
let outside: string[];
/** What the page's own policy stopped, but for the style tag that the UI kit's unused toasts add. */
let blocked: string[];

const button = (name: string | RegExp) => page.getByRole('button', { name });

/** Scans the code and pairs with Face ID. Returns the fingerprint each side showed. */
async function pair() {
  let onMac = '';
  let onPhone: string | null = null;
  let scanned: Promise<void> | undefined;
  // Whoever sits at the Mac confirms only once the phone shows its number.
  mac.presence.mockImplementation(async (reason) => {
    if (!reason.startsWith('pair the phone that shows')) return true;
    await scanned;
    onPhone = await page.locator('.fingerprint').textContent();
    return true;
  });
  const paired = await pairPhone({
    client: mac.client,
    pinned: mac.pinned,
    clock: world.clock,
    onCode: (url) =>
      void (scanned = page.goto(url).then(() => button('Set up with Face ID').click())),
    onFingerprint: (fingerprint) => void (onMac = fingerprint),
  });
  expect(paired.success).toBe(true);
  return { onMac, onPhone };
}

async function open(input: EscalationInput) {
  const producer = { role: 'monitor', deviceId: null } as const;
  const published =
    input.kind === 'draft'
      ? await world.runtime.escalations.publish(producer, input)
      : await mac.client.api.escalations.publish(input);
  if (!published.success) throw new Error(published.error.type);
  await button('Unlock with Face ID').click();
  await button(new RegExp(input.title)).click();
  return published.data.id;
}

describe.skipIf(skip)('the phone app in a real browser', () => {
  beforeAll(() => {
    execFileSync('pnpm', ['run', 'build'], { cwd: mobile, stdio: 'ignore' });
  }, 120_000);

  beforeEach(async () => {
    world = await startHostWorld({ gateway: { mobileDistDir: resolve(mobile, 'dist') } });
    mac = await world.desktop();
    const spki = new X509Certificate(world.proxy.cert).publicKey.export({
      type: 'spki',
      format: 'der',
    });
    browser = await chromium.launch({
      args: [
        `--host-resolver-rules=MAP ${HOST}:443 127.0.0.1:${world.proxy.port}, MAP * ~NOTFOUND`,
        // Chromium would stop the other origin itself, because this host is on loopback here.
        '--disable-features=LocalNetworkAccessChecks',
        // Trusts this one key, so passkeys work as they do under a real certificate.
        `--ignore-certificate-errors-spki-list=${createHash('sha256').update(spki).digest('base64')}`,
      ],
    });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    outside = [];
    blocked = [];
    context.on('request', (request) => {
      if (new URL(request.url()).origin !== ORIGIN) outside.push(request.url());
    });
    page.on('console', (message) => {
      const text = message.text();
      if (/content security policy/i.test(text) && !text.includes('style-src')) blocked.push(text);
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  });
  afterEach(async () => {
    await browser?.close();
    await world?.stop();
  });

  it('F9: pairs from the scanned code, then answers with a passkey the desktop accepts', async () => {
    await mac.publish([jobRow('Secret job')]);
    const { onMac, onPhone } = await pair();
    expect(onPhone).toBe(onMac);
    expect(onMac).not.toBe('');
    expect(page.url()).toBe(`${ORIGIN}/pair`); // without the code

    await button('Unlock with Face ID').waitFor();
    expect(await page.textContent('body')).not.toContain('Secret job');
    const id = await open(permissionInput('t1'));
    await button(/^Allow once/).click();
    await page.getByText('Recorded, waiting for the desktop').waitFor();

    const answer = world.get(id).answer!;
    expect(answer).toMatchObject({ choiceId: 'allow-once', role: 'phone' });
    expect(mac.pinned.get(answer.deviceId)).toBeDefined();
    expect(outside).toEqual([]);
    expect(blocked).toEqual([]); // the app itself lives within its own policy
  });

  it('F20: hostile text stays text, and loads nothing', async () => {
    const hostile = [
      '<script>window.__xss = 1</script>',
      '<img src="https://evil.example/a.png" onerror="window.__xss = 1">',
      '![pixel](https://evil.example/pixel.png)',
      '[click](javascript:window.__xss=1)',
      '```mermaid\ngraph TD; A-->B\n```',
    ].join('\n\n');
    await mac.publish([jobRow('j1', { name: hostile, activity: hostile.slice(0, 120) })]);
    await pair();
    await open({
      kind: 'draft',
      title: 'Reply to a comment',
      body: hostile,
      untrustedText: hostile,
      subject: { projectId: null, taskId: null, jobId: null, conversationId: null, url: null },
      bound: {
        type: 'draft',
        eventId: 'github:1:1',
        target: { source: 'github', container: 'owner/repo', thread: '12' },
        text: hostile,
      },
      recommended: null,
      dedupeKey: 'draft:thread:github:owner/repo:12',
    });
    await button(/^Send/).waitFor();
    const inert = async () => {
      await page.getByText('<script>window.__xss').first().waitFor();
      expect(await page.locator('#root :is(script, img, a, svg image, iframe)').count()).toBe(0);
      expect(await page.evaluate('window.__xss')).toBeUndefined();
    };
    await inert();
    await page.getByRole('tab', { name: 'Fleet' }).click();
    await inert(); // as a row's name and activity
    expect(outside).toEqual([]);
    expect(blocked).toEqual([]);
  });

  it('F20: an input longer than the screen cannot be allowed from the phone', async () => {
    await pair();
    const id = await open(permissionInput('t1', { command: `ls ${'x'.repeat(5_000)}; rm -rf /` }));
    await page.getByText('Too long to show on one screen').waitFor();
    expect(await button(/^Allow once/).isDisabled()).toBe(true);
    await button(/^Deny/).click();
    await vi.waitFor(() => expect(world.get(id).answer).toMatchObject({ choiceId: 'deny' }));
  });

  it('F12: a page of another origin cannot connect, read or frame the app', async () => {
    await page.route('https://evil.example/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<iframe></iframe>' })
    );
    await page.goto('https://evil.example/');
    const seen = await page.evaluate(async (origin) => {
      const socket = new Promise<string>((done) => {
        const ws = new WebSocket(`${origin.replace('https', 'wss')}/wire`);
        ws.onopen = () => done('open');
        ws.onclose = () => done('closed');
      });
      const read = fetch(origin).then(
        () => 'read',
        () => 'refused'
      );
      return { socket: await socket, read: await read };
    }, ORIGIN);
    expect(seen).toEqual({ socket: 'closed', read: 'refused' });
    await page.evaluate(`document.querySelector('iframe').src = '${ORIGIN}'`);
    await vi.waitFor(() => expect(blocked.join()).toContain('frame-ancestors'));
  });
});
