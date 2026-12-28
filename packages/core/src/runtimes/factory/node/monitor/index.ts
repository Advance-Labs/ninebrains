/**
 * Owner: P-02 (GitHub, config, send identities), P-03 (Linear, Slack) and P-04 (rules, pipeline).
 * The push and host lines of the status still come from C0-C's fake until the owners replace them.
 *
 * A rejected credential is `auth_expired` in the status; E-06's `credential_rejected` check turns
 * that into the one `host` escalation, so nothing here raises a second one.
 */
import type { TimerHandle } from '@emdash/shared/scheduling';
import type { FactoryEvent } from '../../api/events';
import { createInMemoryMonitor } from '../../api/fakes/services';
import { monitorConfigSchema, type MonitorConfig } from '../../api/monitor';
import type { GitHubAppTokenMinter, SecretStore, TriageModel } from '../../api/ports';
import type {
  EscalationService,
  FleetService,
  HeartbeatService,
  MonitorService,
  ProposalService,
  ServiceDeps,
} from '../../api/services';
import { checkSendIdentities, type Identity, type SendSource } from '../secrets/send-identity';
import { createGitHubSource, GITHUB_POLL_MS } from './github';
import { createLinearSource } from './linear';
import { createPipeline } from './pipeline';
import { createPoller, type Poller } from './poller';
import { createSlackSource } from './slack';
import { createMonitorStore } from './store';

const IDENTITY_RETRY_MS = 10 * 60_000;
/** Linear and Slack (P-03). */
const CHAT_POLL_MS = 2 * 60_000;
const OFF: MonitorConfig = { github: null, linear: null, slack: null };

const unverified = (config: MonitorConfig): MonitorConfig => ({
  ...config,
  linear: config.linear && { ...config.linear, sendAllowed: false },
  slack: config.slack && { ...config.slack, sendAllowed: false },
});

export function createMonitor(
  deps: ServiceDeps & {
    heartbeat: HeartbeatService;
    escalations: EscalationService;
    fleet: FleetService;
    secrets: SecretStore;
    tokenMinter: GitHubAppTokenMinter;
    proposals: ProposalService;
    triage: TriageModel;
  },
  { fetch: request = fetch }: { fetch?: typeof fetch } = {}
): Required<MonitorService> {
  const { clock, audit, heartbeat, escalations, fleet, secrets, tokenMinter, proposals } = deps;
  const store = createMonitorStore(deps.config.stateDir, () => clock.now());
  // Not an emitter: a listener's error must stop the cursor, and an emitter swallows it.
  let configured = OFF;
  const pipeline = createPipeline({ ...deps, monitorConfig: () => configured });
  const listeners = new Set<(event: FactoryEvent) => void>([pipeline.onEvent]);
  const others = createInMemoryMonitor({ ...deps, audit: { append: () => {} } });

  const read = {
    linear: createLinearSource({ secrets, fetch: request }),
    slack: createSlackSource({ secrets, fetch: request }),
  };

  let github: Poller | null = null;
  let chat: Partial<Record<SendSource, Poller>> = {};
  /** Slack is optional: configured without a token it is off, not failing. */
  let slackOff = false;
  let identities: Partial<Record<SendSource, Identity>> = {};
  let effective = OFF;
  let current = { stop: new AbortController(), done: Promise.resolve() };
  let retry: TimerHandle | undefined;

  function startGitHub(config: NonNullable<MonitorConfig['github']>, signal: AbortSignal): Poller {
    const source = createGitHubSource({
      config,
      clock,
      tokenMinter,
      publishedPrs: () => fleet.rows().flatMap((row) => (row.pr ? [row.pr.url] : [])),
      cursor: store.get('github'),
      deliver(found, cursor) {
        // A round that outlives its config must not write over its successor's cursor.
        signal.throwIfAborted();
        store.deliver('github', found, cursor, (event) => listeners.forEach((l) => l(event)));
      },
      fetch: request,
    });
    return createPoller({
      clock,
      intervalMs: GITHUB_POLL_MS,
      isPaused: () => heartbeat.current().paused,
      poll: (stop) => source.poll(stop),
    });
  }

  function startChat(source: SendSource, config: MonitorConfig, signal: AbortSignal): Poller {
    return createPoller({
      clock,
      intervalMs: CHAT_POLL_MS,
      isPaused: () => heartbeat.current().paused,
      async poll(stop) {
        const cursors = (store.get(source) ?? {}) as Record<string, string>;
        const found = await read[source](config, { cursors, now: clock.now(), signal: stop });
        signal.throwIfAborted();
        if (source === 'slack') slackOff = !found.enabled;
        // Before the cursor moves, so a crash proposes again rather than never. One issue is one
        // proposal, also after it was consumed or dismissed.
        for (const proposal of found.proposals) {
          if (proposals.list().some(({ id }) => id === proposal.id)) continue;
          const event = found.events.find(({ id }) => id === proposal.eventId);
          if (event) pipeline.propose(proposal, event);
          else proposals.add(proposal);
        }
        store.deliver(source, found.events, found.cursors, (event) =>
          listeners.forEach((l) => l(event))
        );
        return { error: found.error, retryAt: found.retryAt ?? undefined };
      },
    });
  }

  /** The send-identity check (SEC-54). Nothing may send until it has passed. */
  async function verify(config: MonitorConfig, signal: AbortSignal): Promise<void> {
    const retract = async (dedupeKey: string) => {
      for (const e of escalations.list()) {
        if (e.dedupeKey !== dedupeKey || e.producer !== 'host') continue;
        if (e.state === 'open' || e.state === 'answered')
          escalations.retract(null, e.id, 'resolved');
      }
    };
    try {
      for (const source of ['linear', 'slack'] as const) {
        if (!config[source]) await retract(`host:send-identity:${source}`);
      }
      const checked = await checkSendIdentities(config, {
        secrets,
        publish: async (input) => {
          if (!signal.aborted) await escalations.publish({ role: 'host', deviceId: null }, input);
        },
        retract: async (key) => {
          if (!signal.aborted) await retract(key);
        },
        fetch: (url, init) =>
          request(url, {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
          }),
      });
      if (signal.aborted) return;
      effective = checked.config;
      identities = checked.identities;
    } catch (error) {
      if (signal.aborted) return;
      process.stderr.write(`send-identity check failed: ${String(error)}\n`);
    }
    // Slack or Linear was unreachable, or a token is not there yet.
    if (Object.values(identities).includes('unverified')) {
      retry = clock.schedule(
        IDENTITY_RETRY_MS,
        () => {
          current.done = verify(config, signal);
        },
        { unref: true }
      );
    }
  }

  function stop(): Promise<unknown> {
    current.stop.abort();
    retry?.dispose();
    return Promise.all([
      current.done,
      github?.dispose(),
      ...Object.values(chat).map((poller) => poller.dispose()),
    ]);
  }

  function start(config: MonitorConfig): void {
    current = { stop: new AbortController(), done: Promise.resolve() };
    const { signal } = current.stop;
    identities = {};
    configured = config;
    effective = unverified(config);
    others.configure(config);
    github = config.github && startGitHub(config.github, signal);
    chat = {};
    slackOff = false;
    for (const source of ['linear', 'slack'] as const) {
      if (config[source]) chat[source] = startChat(source, config, signal);
    }
    current.done = verify(config, signal);
  }

  const saved = monitorConfigSchema.safeParse(store.get('config'));
  start(saved.success ? saved.data : OFF);
  let stopping: Promise<unknown> = Promise.resolve();

  return {
    config: () => effective,
    settings: () => ({ config: configured, identities: { ...identities } }),
    onEvent(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async ready() {
      // A new config, or a retry, starts another check.
      let checked: Promise<void>;
      do {
        checked = current.done;
        await checked;
      } while (checked !== current.done);
    },
    onDraft: pipeline.onDraft,
    status() {
      const status = others.status();
      status.triage = deps.triage.status?.() ?? status.triage;
      for (const source of ['linear', 'slack'] as const) {
        const poller = chat[source];
        if (poller) status[source] = poller.status();
        // The source's own error says more.
        if (identities[source] === 'mismatch') status[source].error ??= 'config';
      }
      if (slackOff) status.slack.enabled = false;
      return github ? { ...status, github: github.status() } : status;
    },
    configure(next) {
      stopping = Promise.all([stopping, stop()]);
      store.set('config', next);
      // Turned on again later, the source starts at "now", not where it was left.
      for (const source of ['github', 'linear', 'slack'] as const) {
        if (!next[source]) store.clear(source);
      }
      audit.append({
        at: clock.now(),
        type: 'configure',
        deviceId: null,
        requestId: null,
        bindingHash: null,
        detail: 'monitor',
      });
      start(next);
    },
    async dispose() {
      await Promise.all([stopping, stop()]);
      pipeline.dispose();
      store.close();
    },
  };
}
