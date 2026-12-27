/**
 * Owner: P-02 (GitHub, config, send identities) and P-03 (Linear, Slack). Their status, the triage,
 * push and host lines still come from C0-C's fake until the owners replace them.
 *
 * A rejected credential is `auth_expired` in the status; E-06's `credential_rejected` check turns
 * that into the one `host` escalation, so nothing here raises a second one.
 */
import type { TimerHandle } from '@emdash/shared/scheduling';
import type { FactoryEvent } from '../../api/events';
import { createInMemoryMonitor } from '../../api/fakes/services';
import { monitorConfigSchema, type MonitorConfig } from '../../api/monitor';
import type { GitHubAppTokenMinter, SecretStore } from '../../api/ports';
import type {
  EscalationService,
  FleetService,
  HeartbeatService,
  MonitorService,
  ServiceDeps,
} from '../../api/services';
import { checkSendIdentities, type Identity, type SendSource } from '../secrets/send-identity';
import { createGitHubSource, GITHUB_POLL_MS } from './github';
import { createPoller, type Poller } from './poller';
import { createMonitorStore } from './store';

const IDENTITY_RETRY_MS = 10 * 60_000;
const OFF: MonitorConfig = { github: null, linear: null, slack: null };

const unverified = (config: MonitorConfig): MonitorConfig => ({
  github: config.github,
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
  },
  { fetch: request = fetch }: { fetch?: typeof fetch } = {}
): Required<MonitorService> {
  const { clock, audit, heartbeat, escalations, fleet, secrets, tokenMinter } = deps;
  const store = createMonitorStore(deps.config.stateDir, () => clock.now());
  // Not an emitter: a listener's error must stop the cursor, and an emitter swallows it.
  const listeners = new Set<(event: FactoryEvent) => void>();
  const others = createInMemoryMonitor({ ...deps, audit: { append: () => {} } });

  let github: Poller | null = null;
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
    return Promise.all([current.done, github?.dispose()]);
  }

  function start(config: MonitorConfig): void {
    current = { stop: new AbortController(), done: Promise.resolve() };
    const { signal } = current.stop;
    identities = {};
    effective = unverified(config);
    others.configure(config);
    github = config.github && startGitHub(config.github, signal);
    current.done = verify(config, signal);
  }

  const saved = monitorConfigSchema.safeParse(store.get('config'));
  start(saved.success ? saved.data : OFF);
  let stopping: Promise<unknown> = Promise.resolve();

  return {
    config: () => effective,
    onEvent(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    status() {
      const status = others.status();
      for (const source of ['linear', 'slack'] as const) {
        if (identities[source] === 'mismatch') status[source].error = 'config';
      }
      return github ? { ...status, github: github.status() } : status;
    },
    configure(next) {
      stopping = Promise.all([stopping, stop()]);
      store.set('config', next);
      // Turned on again later, the source starts at "now", not where it was left.
      if (!next.github) store.clear('github');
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
      store.close();
    },
  };
}
