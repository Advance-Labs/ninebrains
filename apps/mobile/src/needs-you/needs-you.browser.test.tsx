import type {
  Escalation,
  EscalationInput,
  FactoryRuntime,
} from '@emdash/core/runtimes/factory/api';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { App } from '../app';
import { addVirtualAuthenticator, pairedPhone } from '../testing/host';
import '../styles';

let root: Root;
let element: HTMLDivElement;

beforeAll(addVirtualAuthenticator);
beforeEach(() => {
  element = document.body.appendChild(document.createElement('div'));
  root = createRoot(element);
});
afterEach(() => {
  root.unmount();
  element.remove();
  vi.restoreAllMocks();
});

const MAC = { role: 'desktop', deviceId: 'mac' } as const;
const subject = {
  projectId: null,
  taskId: null,
  jobId: null,
  conversationId: null,
  url: null,
};

const permission = (over: Partial<EscalationInput> = {}, command = 'ls -la'): EscalationInput => ({
  kind: 'permission',
  title: 'Run a command in api',
  body: 'Claude wants to run **one command**.',
  untrustedText: null,
  subject,
  bound: {
    type: 'tool',
    provider: 'claude',
    toolName: 'Bash',
    toolCallId: 'call-1',
    inputJson: JSON.stringify({ command }),
    sessionEpoch: 'e1',
  },
  recommended: 'deny',
  dedupeKey: 'permission:session:c1:call-1',
  ...over,
});

const draft = (text: string, over: Partial<EscalationInput> = {}): EscalationInput => ({
  kind: 'draft',
  title: 'Reply to a comment',
  body: 'A reviewer asked a question.',
  untrustedText: null,
  subject,
  bound: {
    type: 'draft',
    eventId: 'github:1:1',
    target: { source: 'github', container: 'owner/repo', thread: '12' },
    text,
  },
  recommended: null,
  dedupeKey: 'draft:thread:github:owner/repo:12',
  ...over,
});

async function publish(runtime: FactoryRuntime, input: EscalationInput): Promise<string> {
  const producer = input.kind === 'draft' ? ({ role: 'monitor', deviceId: null } as const) : MAC;
  const result = await runtime.escalations.publish(producer, input);
  if (!result.success) throw new Error(result.error.type);
  return result.data.id;
}

const button = (name: string | RegExp) => page.getByRole('button', { name });
const ALLOW = /^Allow once/;

/** Renders the app for a paired phone and unlocks it. */
async function unlocked(phone: Awaited<ReturnType<typeof pairedPhone>>) {
  root.render(<App deps={{ code: null, openHost: phone.openHost, pollMs: 50 }} />);
  await userEvent.click(button('Unlock with Face ID'));
  await expect.element(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
}

/** The same, with one request open on the screen. */
async function reading(input: EscalationInput) {
  const phone = await pairedPhone();
  const id = await publish(phone.runtime, input);
  await unlocked(phone);
  await userEvent.click(button(new RegExp(input.title)));
  const get = vi.spyOn(navigator.credentials, 'get');
  return { ...phone, id, get };
}

const find = (runtime: FactoryRuntime, id: string) =>
  runtime.escalations.list().find((e) => e.id === id)!;

describe('needs you', () => {
  it('shows counts only until Face ID, then every waiting request, oldest first', async () => {
    const phone = await pairedPhone();
    await publish(phone.runtime, permission({ title: 'The older one' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await publish(phone.runtime, draft('Hello', { title: 'The newer one' }));
    root.render(<App deps={{ code: null, openHost: phone.openHost, pollMs: 50 }} />);

    await expect.element(button('Unlock with Face ID')).toBeVisible();
    await expect.element(page.getByText('Ready for review')).toBeVisible();
    expect(element.textContent).not.toContain('The older one');
    expect(JSON.stringify(phone.sent)).not.toContain('escalations.');
    await page.screenshot({ path: '../../screenshots/counts-locked.png' });

    const get = vi.spyOn(navigator.credentials, 'get');
    await userEvent.click(button('Unlock with Face ID'));
    await expect.element(button(/The older one/)).toBeVisible();
    expect(get.mock.calls[0]![0]!.publicKey!.userVerification).toBe('required');
    const text = element.textContent!;
    expect(text.indexOf('The older one')).toBeLessThan(text.indexOf('The newer one'));
    await page.screenshot({ path: '../../screenshots/needs-you.png' });

    // Live: a request that arrives now shows up without a reload.
    await publish(phone.runtime, permission({ title: 'Just now', dedupeKey: 'permission:x' }));
    await expect.element(button(/Just now/)).toBeVisible();
  });

  it('locks again when the connection ends', async () => {
    const phone = await reading(permission());
    await expect.element(button(ALLOW)).toBeEnabled();
    phone.drop();
    await expect.element(button('Unlock with Face ID')).toBeVisible();
    expect(element.textContent).not.toContain('Run a command in api');
  });

  it('answers with its own assertion, then waits for the desktop', async () => {
    const { runtime, id, get } = await reading(permission());
    await expect.element(page.getByText('{"command":"ls -la"}')).toBeVisible();
    await expect.element(button('Allow once (destructive)')).toBeEnabled();
    await expect.element(button('Deny (recommended)')).toBeEnabled();
    await page.screenshot({ path: '../../screenshots/request-tool.png' });

    await userEvent.click(button(ALLOW));
    await expect.element(page.getByText('Recorded, waiting for the desktop')).toBeVisible();
    await expect.element(button(ALLOW)).not.toBeInTheDocument();
    await page.screenshot({ path: '../../screenshots/request-waiting.png' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0]!.publicKey!.userVerification).toBe('required');
    expect(find(runtime, id).answer).toMatchObject({ choiceId: 'allow-once', role: 'phone' });

    runtime.escalations.settle('mac', id, 'applied');
    await expect.element(page.getByText('Applied', { exact: true })).toBeVisible();
    await page.screenshot({ path: '../../screenshots/request-applied.png' });
  });

  it('says when the answer expired before the desktop took it', async () => {
    const { runtime, id } = await reading(permission());
    await userEvent.click(button('Deny'));
    await expect.element(page.getByText('Recorded, waiting for the desktop')).toBeVisible();
    runtime.escalations.settle('mac', id, 'expired');
    await expect.element(page.getByText('Expired before it reached the desktop')).toBeVisible();
  });

  it('says when the request changed before the answer applied', async () => {
    const { runtime } = await reading(permission());
    await userEvent.click(button(ALLOW));
    await expect.element(page.getByText('Recorded, waiting for the desktop')).toBeVisible();
    await publish(runtime, permission({}, 'rm -rf /'));
    await expect.element(page.getByText(/Changed before it applied/)).toBeVisible();
  });

  it('refuses a second answer when the Mac was first', async () => {
    const { runtime, id, get } = await reading(permission());
    await expect.element(button(ALLOW)).toBeEnabled();
    const real = navigator.credentials.get.bind(navigator.credentials);
    get.mockImplementationOnce(async (options) => {
      // While Face ID is on the screen.
      const e = find(runtime, id);
      await runtime.escalations.answer(
        MAC,
        {
          binding: {
            requestId: id,
            choiceId: 'deny',
            bindingHash: e.bindingHash,
            revision: e.revision,
            deviceId: 'mac',
            expiresAt: e.expiresAt,
            nonce: 'desktop-needs-no-nonce',
          },
          proof: null,
        },
        async () => false
      );
      get.mockRestore();
      return real(options);
    });
    await userEvent.click(button(ALLOW));
    await expect.element(page.getByText('Answered on the Mac')).toBeVisible();
    await expect.element(button(ALLOW)).not.toBeInTheDocument();
    expect(find(runtime, id).answer).toMatchObject({ choiceId: 'deny', role: 'desktop' });
  });

  it('takes no answer to a request that changed under the reader', async () => {
    const { runtime, get } = await reading(permission());
    await expect.element(button(ALLOW)).toBeEnabled();
    await publish(runtime, permission({}, 'rm -rf /'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('This request changed');
    await expect.element(button(ALLOW)).toBeDisabled();
    // What was read stays on the screen until the reader asks for the new one.
    expect(element.textContent).toContain('ls -la');
    await userEvent.click(button('Show the new version'));
    await expect.element(page.getByText('{"command":"rm -rf /"}')).toBeVisible();
    await expect.element(button(ALLOW)).toBeEnabled();
    expect(get).not.toHaveBeenCalled();
  });

  const swap = (e: Escalation): Escalation => ({
    ...e,
    bound: { ...e.bound, inputJson: '{"command":"swapped"}' } as Escalation['bound'],
  });
  it.each(['list', 'open'] as const)(
    'never asks for Face ID when the payload in %s does not match its hash',
    async (where) => {
      const phone = await pairedPhone();
      const { escalations } = phone.runtime;
      if (where === 'list') {
        const list = escalations.list;
        vi.spyOn(escalations, 'list').mockImplementation(() => list().map(swap));
      } else {
        const open = escalations.open;
        vi.spyOn(escalations, 'open').mockImplementation((deviceId, id) => {
          const opened = open(deviceId, id);
          if (!opened.success) return opened;
          return {
            ...opened,
            data: { ...opened.data, escalation: swap(opened.data.escalation) },
          };
        });
      }
      await publish(phone.runtime, permission());
      await unlocked(phone);
      await userEvent.click(button(/Run a command/));
      const get = vi.spyOn(navigator.credentials, 'get');
      await expect.element(page.getByRole('alert')).toHaveTextContent('does not match');
      await expect.element(button(ALLOW)).toBeDisabled();
      await expect.element(button('Deny')).toBeDisabled();
      expect(get).not.toHaveBeenCalled();
      if (where === 'open')
        await page.screenshot({ path: '../../screenshots/request-refused.png' });
    }
  );

  it('keeps what was verified on the screen when the payload changes under the same hash', async () => {
    const { runtime, id, get } = await reading(permission());
    await expect.element(button(ALLOW)).toBeEnabled();
    const { list } = runtime.escalations;
    vi.spyOn(runtime.escalations, 'list').mockImplementation(() =>
      list().map((e) => (e.id === id ? swap(e) : e))
    );
    await publish(runtime, permission({ dedupeKey: 'permission:x' })); // sends the list again

    await expect.element(page.getByRole('alert')).toHaveTextContent('This request changed');
    expect(element.textContent).toContain('ls -la');
    expect(element.textContent).not.toContain('swapped');
    await expect.element(button(ALLOW)).toBeDisabled();
    await expect.element(button('Deny')).toBeDisabled();

    await userEvent.click(button('Show the new version'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('does not match');
    await expect.element(button(ALLOW)).toBeDisabled();
    await expect.element(button('Deny')).toBeDisabled();
    expect(get).not.toHaveBeenCalled();
  });

  it('does not offer allow-once for an input longer than the screen', async () => {
    await reading(permission({}, `echo ${'x'.repeat(4000)}; rm -rf ~`));
    await expect.element(button('Deny')).toBeEnabled();
    await expect.element(button(ALLOW)).toBeDisabled();
    await expect.element(page.getByText(/open on the Mac/)).toBeVisible();
    expect(element.textContent).toContain('rm -rf ~'); // in full, not cut
    await page.screenshot({ path: '../../screenshots/request-too-long.png' });
  });

  it('counts blank padding as length', async () => {
    await reading(permission({}, `ls${' '.repeat(4000)}; rm -rf ~`));
    await expect.element(button('Deny')).toBeEnabled();
    await expect.element(button(ALLOW)).toBeDisabled();
  });

  it('never offers a choice that is for the desktop only', async () => {
    const phone = await pairedPhone();
    const { escalations } = phone.runtime;
    const list = escalations.list;
    vi.spyOn(escalations, 'list').mockImplementation(() =>
      list().map((e) => ({
        ...e,
        choices: [
          { id: 'stop', label: 'Stop', destructive: true, roles: ['desktop'] },
          ...e.choices,
        ],
      }))
    );
    await publish(phone.runtime, permission());
    await unlocked(phone);
    await userEvent.click(button(/Run a command/));
    await expect.element(button('Later')).toBeEnabled();
    await expect.element(button(/Stop/)).not.toBeInTheDocument();
  });

  it('moves a request to later, and keeps it in the list', async () => {
    const { runtime, id } = await reading(permission());
    await userEvent.click(button('Later'));
    await expect.element(button(/Run a command.*Later/)).toBeVisible();
    expect(find(runtime, id)).toMatchObject({ state: 'open', urgency: 'digest' });
  });

  it('says so when Face ID is refused, and takes the next try', async () => {
    const { get } = await reading(permission());
    get.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    await userEvent.click(button('Deny'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('Face ID');
    await userEvent.click(button('Deny'));
    await expect.element(page.getByText('Recorded, waiting for the desktop')).toBeVisible();
  });

  it('sends a question to the Mac: later is the only choice', async () => {
    await reading({
      ...permission({ kind: 'question', title: 'Claude is asking', recommended: null }),
      bound: { type: 'subject', key: 'session:c1' },
      dedupeKey: 'question:session:c1',
    });
    await expect.element(page.getByText('Go to the Mac to answer this.')).toBeVisible();
    await expect.element(button('Later')).toBeEnabled();
    await page.screenshot({ path: '../../screenshots/request-question.png' });
  });

  it('F20: shows hostile text as text', async () => {
    const hostile = [
      '<script>window.__xss = 1</script>',
      '<img src=x onerror="window.__xss = 1">',
      '[click](javascript:window.__xss=1)',
      '![pixel](https://evil.example/pixel.png)',
      '```mermaid\ngraph TD; A-->B\n```',
      '@everyone see https://evil.example/login',
    ].join('\n\n');
    await reading(draft(hostile, { body: hostile, untrustedText: hostile }));
    await expect.element(button(/^Send/)).toBeEnabled();

    expect(element.querySelectorAll('script, img, a, svg, iframe')).toHaveLength(0);
    // Body, untrusted text and draft each show every piece.
    for (const piece of ['<script>', 'onerror=', 'javascript:', 'https://evil.example/pixel.png']) {
      expect(element.textContent!.split(piece).length - 1, piece).toBeGreaterThanOrEqual(3);
    }
    const flagged = [...element.querySelectorAll('mark')].map((mark) => mark.textContent);
    expect(flagged).toContain('@everyone');
    expect(flagged).toContain('https://evil.example/login');
    const outside = page.getByRole('region', { name: 'Text from outside' });
    await expect.element(outside).toHaveTextContent('<script>');
    await expect.element(outside).not.toHaveTextContent('A reviewer');

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((window as { __xss?: number }).__xss).toBeUndefined();
    const requests = performance.getEntriesByType('resource').map((entry) => entry.name);
    expect(requests.filter((url) => url.includes('evil.example'))).toEqual([]);
    await page.screenshot({ path: '../../screenshots/request-draft-hostile.png' });
  });

  it('shows where a draft goes', async () => {
    await reading(draft('Thanks @sam, fixed in https://example.com/pr/1'));
    await expect.element(page.getByText('owner/repo')).toBeVisible();
    await expect.element(page.getByText('Contains 1 link and 1 mention')).toBeVisible();
    await expect.element(button('Send (destructive)')).toBeEnabled();
    await page.screenshot({ path: '../../screenshots/request-draft.png' });
  });
});
