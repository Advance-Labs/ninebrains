import type {
  EscalationInput,
  FactoryRuntime,
  FleetRow,
  MonitorStatus,
} from '@emdash/core/runtimes/factory/api';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { App, type AppDeps } from '../app';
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

const MINUTE = 60_000;
const MAC = { role: 'desktop', deviceId: 'mac' } as const;
const MONITOR = { role: 'monitor', deviceId: null } as const;
const subject = {
  projectId: null,
  taskId: null,
  jobId: null,
  conversationId: null,
  url: null,
};

type Agent = NonNullable<FleetRow['signals']['agent']>;
const row = (
  id: string,
  status: Agent['status'],
  over: Partial<FleetRow> = {},
  seen = false
): FleetRow => ({
  id,
  name: id,
  activity: '',
  group: 'done', // the host derives its own
  signal: 'live',
  sinceMs: Date.now(),
  signals: {
    job: null,
    agent: { status, notificationType: null, seen },
    landing: null,
    stall: null,
  },
  pr: null,
  diff: null,
  tier: null,
  escalationIds: [],
  sourceDeviceId: '',
  receivedAt: null,
  ...over,
});

const publishRows = (runtime: FactoryRuntime, rows: FleetRow[]) =>
  runtime.fleet.publish('mac', {
    rows,
    idleMs: 0,
    pause: { paused: false, reason: null, at: null, source: null },
  });

const permission = (taskId: string): EscalationInput => ({
  kind: 'permission',
  title: 'Run a command',
  body: '',
  untrustedText: null,
  subject: { ...subject, taskId },
  bound: {
    type: 'tool',
    provider: 'claude',
    toolName: 'Bash',
    toolCallId: 'call-1',
    inputJson: '{"command":"ls"}',
    sessionEpoch: 'e1',
  },
  recommended: null,
  dedupeKey: 'permission:session:c1:call-1',
});

const draft = (text: string, over: Partial<EscalationInput> = {}): EscalationInput => ({
  kind: 'draft',
  title: 'Reply to a comment',
  body: '',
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
  const result = await runtime.escalations.publish(input.kind === 'draft' ? MONITOR : MAC, input);
  if (!result.success) throw new Error(result.error.type);
  return result.data.id;
}

const button = (name: string | RegExp) => page.getByRole('button', { name });
const tab = (name: string) => userEvent.click(page.getByRole('tab', { name }));
const group = (name: string) => page.getByRole('region', { name });
const shot = (name: string) => page.screenshot({ path: `../../screenshots/${name}.png` });

type Phone = Awaited<ReturnType<typeof pairedPhone>>;
const render = (phone: Phone, over: Partial<AppDeps> = {}) =>
  root.render(<App deps={{ code: null, openHost: phone.openHost, pollMs: 50, ...over }} />);

async function unlocked(phone: Phone) {
  render(phone);
  await userEvent.click(button('Unlock with Face ID'));
  await tab('Fleet');
}

const find = (runtime: FactoryRuntime, id: string) =>
  runtime.escalations.list().find((e) => e.id === id)!;

describe('fleet', () => {
  it('shows counts only until Face ID', async () => {
    const phone = await pairedPhone();
    publishRows(phone.runtime, [row('Secret task', 'error'), row('Other', 'working')]);
    render(phone);
    await expect.element(button('Unlock with Face ID')).toBeVisible();
    await expect.element(page.getByText('Ready for review')).toBeVisible();
    expect(element.textContent).not.toContain('Secret task');
    expect(JSON.stringify(phone.sent)).not.toMatch(/fleet\.rows|digest\.|monitor\./);
    await shot('fleet-locked');
  });

  it('lists the four groups the host derived, oldest first', async () => {
    const phone = await pairedPhone();
    const now = Date.now();
    // Ages end at the last heartbeat, which can be just before `now`: none is a whole hour.
    publishRows(phone.runtime, [
      row('Newer blocker', 'error', { sinceMs: now - 2 * MINUTE }),
      row('Older blocker', 'error', { sinceMs: now - 3.5 * 60 * MINUTE, activity: 'Tests fail' }),
      row('Finished turn', 'completed', {
        pr: { number: 42, url: 'https://github.com/o/r/pull/42', ci: 'green' },
        diff: { added: 120, removed: 7 },
        tier: 'standard',
      }),
      row('Busy task', 'working', { activity: 'Editing fleet.ts' }),
      row('Old task', 'idle', {}, true),
    ]);
    await unlocked(phone);

    await expect.element(group('Needs you')).toHaveTextContent('Older blocker');
    await expect.element(group('Needs you')).toHaveTextContent('Tests fail');
    await expect.element(group('Needs you')).toHaveTextContent('3h');
    const text = element.textContent!;
    expect(text.indexOf('Older blocker')).toBeLessThan(text.indexOf('Newer blocker'));
    const ready = group('Ready for review');
    for (const chip of ['Finished turn', '#42', 'CI green', 'standard', '+120', '−7']) {
      await expect.element(ready).toHaveTextContent(chip);
    }
    await expect.element(group('Working')).toHaveTextContent('Editing fleet.ts');
    // Done is a count until it is opened.
    await expect.element(page.getByText('Old task')).not.toBeVisible();
    await shot('fleet');
    await userEvent.click(page.getByText('Done (1)'));
    await expect.element(page.getByText('Old task')).toBeVisible();

    // Live, and the host's word is final.
    publishRows(phone.runtime, [row('Busy task', 'error', { group: 'working' })]);
    await expect.element(group('Needs you')).toHaveTextContent('Busy task');
  });

  it('marks rows the host has no signal for', async () => {
    const phone = await pairedPhone();
    const silent = row('Quiet task', 'working');
    publishRows(phone.runtime, [{ ...silent, signals: { ...silent.signals, agent: null } }]);
    await unlocked(phone);
    await userEvent.click(page.getByText('Done (1)'));
    await expect.element(group('Done')).toHaveTextContent('Quiet task');
    await expect.element(group('Done')).toHaveTextContent('No signal');
    await shot('fleet-no-signal');
  });

  it('shows an answered request as working until the desktop settles it', async () => {
    const phone = await pairedPhone();
    const { runtime, deviceId } = phone;
    publishRows(runtime, [row('api task', 'working')]);
    const id = await publish(runtime, permission('api task'));
    await unlocked(phone);
    await expect.element(group('Needs you')).toHaveTextContent('api task');

    const opened = runtime.escalations.open(deviceId, id);
    if (!opened.success) throw new Error(opened.error.type);
    const { escalation, nonce } = opened.data;
    const answered = await runtime.escalations.answer(
      { role: 'phone', deviceId },
      {
        binding: {
          requestId: id,
          choiceId: 'deny',
          bindingHash: escalation.bindingHash,
          revision: escalation.revision,
          deviceId,
          ...nonce,
        },
        proof: { authenticatorData: '', clientDataJSON: '', signature: '' },
      },
      async () => true
    );
    expect(answered.success).toBe(true);
    await expect.element(group('Working')).toHaveTextContent('Waiting for the desktop');
    await expect.element(group('Needs you')).not.toHaveTextContent('api task');
    await shot('fleet-waiting');

    runtime.escalations.settle('mac', id, 'applied');
    await expect.element(group('Working')).not.toHaveTextContent('Waiting for the desktop');
    await expect.element(group('Working')).toHaveTextContent('api task');
  });
});

describe('digest', () => {
  const line = {
    source: 'github',
    kind: 'event',
    subjectKey: 'pr:o/r#1',
    count: 1,
    title: 'A line',
    summary: 'Something happened.',
    quote: null,
    url: null,
    escalationId: null,
    eventId: null,
  } as const;

  it('sends a draft with its own assertion, then says what became of it', async () => {
    const phone = await pairedPhone();
    const id = await publish(phone.runtime, draft('Thanks @sam, see https://example.com/pr/1'));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    await expect.element(page.getByText('github, owner/repo, 12')).toBeVisible();
    expect([...element.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual([
      '@sam',
      'https://example.com/pr/1',
    ]);
    await expect.element(button('Send (destructive)')).toBeEnabled();
    await shot('digest-draft');

    const get = vi.spyOn(navigator.credentials, 'get');
    await userEvent.click(button('Send (destructive)'));
    await expect.element(page.getByText('Recorded, waiting for the host')).toBeVisible();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0]!.publicKey!.userVerification).toBe('required');
    expect(find(phone.runtime, id).answer).toMatchObject({ choiceId: 'send', role: 'phone' });
    await expect.element(button('Send (destructive)')).not.toBeInTheDocument();

    phone.runtime.escalations.settle(null, id, 'applied');
    await expect.element(page.getByText('Applied')).toBeVisible();
  });

  it('discards a draft', async () => {
    const phone = await pairedPhone();
    const id = await publish(phone.runtime, draft('Hello'));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    await userEvent.click(button('Discard'));
    await expect.element(page.getByText('Recorded, waiting for the host')).toBeVisible();
    expect(find(phone.runtime, id).answer).toMatchObject({ choiceId: 'discard' });
  });

  it('closes a draft kept for later, and can still send it', async () => {
    const phone = await pairedPhone();
    const id = await publish(phone.runtime, draft('Hello'));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    await userEvent.click(button('Later'));
    await expect.element(button('Send (destructive)')).not.toBeInTheDocument();
    await userEvent.click(button(/Reply to a comment/));
    await userEvent.click(button('Send (destructive)'));
    await expect.element(page.getByText('Recorded, waiting for the host')).toBeVisible();
    expect(find(phone.runtime, id).answer).toMatchObject({ choiceId: 'send' });
  });

  it('takes no answer to a draft that changed under the reader', async () => {
    const phone = await pairedPhone();
    await publish(phone.runtime, draft('The first text'));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    await expect.element(button('Send (destructive)')).toBeEnabled();
    await publish(phone.runtime, draft('Another text'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('This draft changed');
    await expect.element(button('Send (destructive)')).toBeDisabled();
    await expect.element(page.getByText('The first text')).toBeVisible();
    await userEvent.click(button('Show the new version'));
    await expect.element(page.getByText('Another text')).toBeVisible();
    await expect.element(button('Send (destructive)')).toBeEnabled();
  });

  it('never asks for Face ID when a draft does not match its hash', async () => {
    const phone = await pairedPhone();
    const { escalations } = phone.runtime;
    const list = escalations.list;
    vi.spyOn(escalations, 'list').mockImplementation(() =>
      list().map((e) =>
        e.bound.type === 'draft' ? { ...e, bound: { ...e.bound, text: 'swapped' } } : e
      )
    );
    await publish(phone.runtime, draft('Hello'));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    const get = vi.spyOn(navigator.credentials, 'get');
    await expect.element(page.getByRole('alert')).toHaveTextContent('does not match');
    await expect.element(button('Send (destructive)')).toBeDisabled();
    await expect.element(button('Discard')).toBeDisabled();
    expect(get).not.toHaveBeenCalled();
  });

  it('shows proposals and activity, with nothing to start from the phone', async () => {
    const phone = await pairedPhone();
    const { fleet } = phone.runtime;
    fleet.addDigest({ ...line, kind: 'proposal', title: 'Fix the flaky test' });
    fleet.addDigest({ ...line, subjectKey: 'pr:o/r#2', title: 'Three comments', count: 3 });
    await unlocked(phone);
    await tab('Digest');
    await expect.element(group('Proposals')).toHaveTextContent('Fix the flaky test');
    await expect.element(group('Proposals')).toHaveTextContent('Start these on the Mac');
    await expect.element(group('Activity')).toHaveTextContent('Three comments');
    await expect.element(group('Activity')).toHaveTextContent('3×');
    await expect.element(button(/Start/)).not.toBeInTheDocument();
    await shot('digest');
    // New lines arrive while the digest is open.
    fleet.addDigest({ ...line, subjectKey: 'pr:o/r#3', title: 'Just in' });
    phone.runtime.tick();
    await expect.element(group('Activity')).toHaveTextContent('Just in');
  });

  it('F19: folds a long digest to 15 lines, drafts included, and opens the rest', async () => {
    const phone = await pairedPhone();
    const { fleet } = phone.runtime;
    await publish(phone.runtime, draft('Thanks'));
    fleet.addDigest({ ...line, subjectKey: 'review', title: 'Review asked', pinned: true });
    fleet.addDigest({ ...line, subjectKey: 'job', kind: 'proposal', title: 'Fix the flaky test' });
    for (let n = 0; n < 13; n++)
      fleet.addDigest({ ...line, subjectKey: `n${n}`, title: `Event ${n}` });
    await unlocked(phone);
    await tab('Digest');
    const lines = () => element.querySelectorAll('[role="tabpanel"] ul.rows > li').length;
    await expect.element(button('2 more')).toBeVisible();
    expect(lines() + 1).toBe(15);
    // What waits for an answer, or was asked for by name, is never what is folded away.
    await expect.element(group('Drafts')).toHaveTextContent('Reply to a comment');
    await expect.element(group('Proposals')).toHaveTextContent('Fix the flaky test');
    await expect.element(group('Activity')).toHaveTextContent('Review asked');
    await expect.element(group('Activity')).toHaveTextContent('Activity (14)');
    await userEvent.click(button('2 more'));
    expect(lines()).toBe(16);
  });

  it('F20: shows hostile text as text', async () => {
    const hostile = [
      '<script>window.__xss = 1</script>',
      '<img src=x onerror="window.__xss = 1">',
      '[click](javascript:window.__xss=1)',
      '![pixel](https://evil.example/pixel.png)',
    ].join('\n');
    const phone = await pairedPhone();
    phone.runtime.fleet.addDigest({ ...line, quote: hostile });
    await publish(phone.runtime, draft(hostile, { untrustedText: hostile }));
    await unlocked(phone);
    await tab('Digest');
    await userEvent.click(button(/Reply to a comment/));
    await expect.element(button('Send (destructive)')).toBeEnabled();
    await expect.element(group('Activity')).toHaveTextContent('onerror=');
    expect(element.querySelectorAll('script, img, a, iframe')).toHaveLength(0);
    // The digest quote, the comment and the draft each show every piece, set apart from our words.
    for (const piece of ['<script>', 'onerror=', 'javascript:', 'https://evil.example/pixel.png']) {
      expect(element.textContent!.split(piece).length - 1, piece).toBe(3);
    }
    expect(element.querySelectorAll('.untrusted')).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((window as { __xss?: number }).__xss).toBeUndefined();
    const requests = performance.getEntriesByType('resource').map((entry) => entry.name);
    expect(requests.filter((url) => url.includes('evil.example'))).toEqual([]);
    await shot('digest-hostile');
  });
});

describe('status', () => {
  it('shows each source, push health and a waiting reboot', async () => {
    const phone = await pairedPhone();
    const base = phone.runtime.monitor.status();
    const now = Date.now();
    const status: MonitorStatus = {
      ...base,
      github: { ...base.github, enabled: true, lastOkAt: now - 3.5 * MINUTE },
      linear: { ...base.linear, enabled: true, error: 'auth_expired', lastOkAt: null },
      push: { ...base.push, activeSubscriptions: 0, consecutiveFailures: 2, pushesToday: 4 },
      host: { ...base.host, rebootRequiredSince: now - 2.5 * 24 * 60 * MINUTE },
    };
    vi.spyOn(phone.runtime.monitor, 'status').mockReturnValue(status);
    await unlocked(phone);
    await tab('Status');
    const item = (name: string) => page.getByRole('listitem').filter({ hasText: name });
    await expect.element(item('GitHub')).toHaveTextContent('OK, checked 3m ago');
    await expect.element(item('Linear')).toHaveTextContent('Sign-in expired');
    await expect.element(item('Slack')).toHaveTextContent('Off');
    await expect.element(item('Notifications')).toHaveTextContent('No phone can receive them');
    await expect.element(item('Host')).toHaveTextContent('Reboot required for 2d');
    await shot('status');
  });
});

describe('banners', () => {
  it('says the host is offline when a connected socket goes silent, until it speaks', async () => {
    const phone = await pairedPhone();
    const opened = vi.fn(phone.openHost);
    render(phone, { silentMs: 400, openHost: opened });
    await expect.element(button('Unlock with Face ID')).toBeVisible();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Host offline');
    await expect.element(button('Pause factory')).toBeDisabled();
    await shot('host-offline');
    phone.runtime.tick(); // a heartbeat
    await expect.element(page.getByText('Host offline')).not.toBeInTheDocument();

    await expect.element(page.getByText('Host offline')).toBeVisible();
    expect(opened).toHaveBeenCalledTimes(1);
    await userEvent.click(button('Reconnect'));
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
  });

  it('blames the network only when the socket cannot connect', async () => {
    const phone = await pairedPhone();
    let up = true;
    const openHost = () => (up ? phone.openHost() : Promise.reject(new Error('down')));
    render(phone, { openHost });
    await expect.element(button('Unlock with Face ID')).toBeVisible();
    up = false;
    phone.drop();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent("Can't reach nb-host: is Tailscale on?");
    up = true;
    await expect.element(button('Unlock with Face ID')).toBeVisible();
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });
});

describe('pause', () => {
  it('pauses with an assertion, without unlocking, and offers no resume', async () => {
    const phone = await pairedPhone();
    render(phone);
    const get = vi.spyOn(navigator.credentials, 'get');
    await userEvent.click(button('Pause factory'));
    await expect.element(page.getByText('Factory paused')).toBeVisible();
    await expect.element(page.getByText('Resume it on the Mac.')).toBeVisible();
    expect(phone.runtime.heartbeat.current().paused).toBe(true);
    expect(get.mock.calls[0]![0]!.publicKey!.userVerification).toBe('required');
    await expect.element(button('Pause factory')).not.toBeInTheDocument();
    await expect.element(button(/resume/i)).not.toBeInTheDocument();
    await shot('paused');

    // The host ends the connection that paused once the Mac resumes; the next pause must still work.
    phone.runtime.heartbeat.resume('mac');
    await userEvent.click(button('Pause factory'));
    await expect.element(page.getByText('Factory paused')).toBeVisible();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('says so when Face ID is refused, and nothing is paused', async () => {
    const phone = await pairedPhone();
    render(phone);
    vi.spyOn(navigator.credentials, 'get').mockRejectedValueOnce(
      new DOMException('no', 'NotAllowedError')
    );
    await userEvent.click(button('Pause factory'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('not paused');
    expect(phone.runtime.heartbeat.current().paused).toBe(false);
    await expect.element(button('Pause factory')).toBeEnabled();
  });
});
