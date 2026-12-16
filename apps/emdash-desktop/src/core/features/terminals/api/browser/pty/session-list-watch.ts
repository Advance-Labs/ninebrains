import { createScope, type Scope } from '@emdash/shared/concurrency';

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

export interface SessionListWatchOptions {
  label: string;
  /** Subscribes within `scope`. Call `failed`, or reject, when the subscription is lost. */
  subscribe: (scope: Scope, failed: (error: unknown) => void) => Promise<void>;
  /** What the list said is no longer current. Runs on every stop and failure. */
  onLost: () => void;
  onFailed: (error: unknown) => void;
}

/** Keeps a host's live session list subscribed, trying again when the subscription fails. */
export class SessionListWatch {
  private scope: Scope | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = FIRST_RETRY_MS;

  constructor(private readonly options: SessionListWatchOptions) {}

  /** Does nothing while subscribed. A pending retry is made now instead. */
  start(): void {
    if (this.scope) return;
    clearTimeout(this.retryTimer);
    const scope = createScope({ label: this.options.label });
    this.scope = scope;
    const failed = (error: unknown) => {
      if (this.scope !== scope) return;
      this.close();
      this.options.onFailed(error);
      this.retryTimer = setTimeout(() => this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    };
    this.options.subscribe(scope, failed).catch(failed);
  }

  /** The subscription works, so the next failure is retried soon again. */
  succeeded(): void {
    this.retryMs = FIRST_RETRY_MS;
  }

  stop(): void {
    clearTimeout(this.retryTimer);
    this.retryMs = FIRST_RETRY_MS;
    this.close();
  }

  private close(): void {
    void this.scope?.dispose();
    this.scope = null;
    this.options.onLost();
  }
}
