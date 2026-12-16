import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';
import { log } from '@core/primitives/logging/browser/logger';

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** A list that takes longer than this is reported, though it may still arrive. */
const SILENT_MS = 10_000;

export interface SessionListWatchOptions {
  label: string;
  controls: () => Iterable<SessionControl>;
  /**
   * Whether the connected server has session control, from its protocol version. Undefined when
   * that cannot be said now, which is never a reason to turn control off.
   */
  supportsControl: () => Promise<boolean | undefined>;
  /** Subscribes within `scope`. Call `failed`, or reject, when the subscription is lost. */
  subscribe: (scope: Scope, failed: (error: unknown) => void) => Promise<void>;
  /** What the list said is no longer current. */
  onLost: () => void;
  onFailed: (error: unknown) => void;
}

/**
 * Keeps a host's live session list subscribed, trying again when the subscription fails, and tells
 * the session controls what is known without it: nothing, or that the server has no control.
 */
export class SessionListWatch {
  private scope: Scope | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private silentTimer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = FIRST_RETRY_MS;
  /** Replaced by `stop`, so an answer about an earlier connection is recognised. */
  private connection = {};
  private unsupported = false;
  private stalled = false;

  constructor(private readonly options: SessionListWatchOptions) {}

  /** Does nothing while subscribed. A pending retry is made now instead. */
  start(): void {
    if (this.scope) return;
    clearTimeout(this.retryTimer);
    const scope = createScope({ label: this.options.label });
    this.scope = scope;
    this.askSupport();
    if (!this.unsupported) {
      clearTimeout(this.silentTimer);
      this.silentTimer = setTimeout(() => this.setStalled(true), SILENT_MS);
    }
    const failed = (error: unknown) => {
      if (this.scope !== scope) return;
      this.close();
      if (!this.unsupported) this.setStalled(true);
      this.options.onFailed(error);
      this.retryTimer = setTimeout(() => this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    };
    this.options.subscribe(scope, failed).catch(failed);
  }

  /** Somebody asked to try again, also when the current subscription is only silent. */
  retry(): void {
    this.retryMs = FIRST_RETRY_MS;
    this.close();
    this.start();
  }

  /** The list arrived. */
  succeeded(): void {
    this.retryMs = FIRST_RETRY_MS;
    clearTimeout(this.silentTimer);
    if (this.stalled) this.setStalled(false);
  }

  /** The host went away. Another server version may answer next. */
  stop(): void {
    this.connection = {};
    this.unsupported = false;
    this.retryMs = FIRST_RETRY_MS;
    clearTimeout(this.retryTimer);
    this.close();
    this.setStalled(false);
  }

  /** Tells a control created later what the others already know. */
  adopt(control: SessionControl): void {
    if (this.unsupported) control.markUnsupported();
    else if (this.stalled) control.setStalled(true);
  }

  private askSupport(): void {
    if (this.unsupported) return;
    const connection = this.connection;
    this.options.supportsControl().then(
      (supported) => {
        if (supported !== false || connection !== this.connection || this.unsupported) return;
        this.unsupported = true;
        clearTimeout(this.silentTimer);
        for (const control of this.options.controls()) control.markUnsupported();
        this.setStalled(false);
      },
      (error: unknown) => log.warn('SessionListWatch: server support is unknown', { error })
    );
  }

  private setStalled(stalled: boolean): void {
    this.stalled = stalled;
    for (const control of this.options.controls()) control.setStalled(stalled);
  }

  private close(): void {
    clearTimeout(this.silentTimer);
    void this.scope?.dispose();
    this.scope = null;
    this.options.onLost();
    // An older server stays one while it is connected, whatever its list does.
    if (this.unsupported) return;
    for (const control of this.options.controls()) control.disconnected();
  }
}
