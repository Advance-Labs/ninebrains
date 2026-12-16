import type {
  SessionController,
  SessionImageUploadResult,
  SessionViewer,
} from '@emdash/core/primitives/session-control/api';
import type { Result } from '@emdash/shared';
import { toast } from '@emdash/ui/react/primitives';
import { action, computed, makeObservable, observable, runInAction } from 'mobx';
import type { TerminalDimensions } from '@core/features/terminals/api/browser/pty/pty-dimensions';
import { getSessionViewer } from '@core/features/terminals/api/browser/pty/session-viewer';
import type { InputOrigin } from '@core/features/terminals/api/browser/pty/terminal-input-origin';
import { log } from '@core/primitives/logging/browser/logger';

const TAKE_CONTROL_TIMEOUT_MS = 10_000;
const MAX_HELD_REPLIES = 32;

type SessionError = { type: string; message?: string };

export type SessionImage = {
  name: string;
  mimeType: string;
  size: number;
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
};

/** Raw calls to the session's runtime. Nothing here is gated; `SessionControl` decides. */
export interface SessionControlTransport {
  sendInput(data: string): void;
  resize(cols: number, rows: number, viewer?: SessionViewer): void;
  takeControl(
    input: TerminalDimensions & { viewer: SessionViewer }
  ): Promise<Result<void, SessionError>>;
  uploadImage(image: SessionImage): Promise<Result<SessionImageUploadResult, SessionError>>;
}

/** The parts of a live session record that decide who controls it. */
export type PublishedSession = TerminalDimensions & {
  startedAt: number;
  controller?: SessionController | null;
};

/**
 * - `unsupported`: a local session or an older server. Everything behaves as if this class did
 *   not exist.
 * - `unknown`: a remote session whose record or whose viewer identity has not arrived.
 * - `unclaimed`: the host supports control and nobody has it.
 * - `controller`: this computer owns the size and the keyboard.
 * - `viewer`: another computer does.
 */
export type SessionRole = 'unsupported' | 'unknown' | 'unclaimed' | 'controller' | 'viewer';

export interface SessionControlOptions {
  transport: SessionControlTransport;
  /** False for local sessions, which have no control. May change while a task is provisioning. */
  isRemote: () => boolean;
  viewer?: () => Promise<SessionViewer>;
  onTakeControlFailed?: (hadInput: boolean) => void;
}

/**
 * Decides what one shared terminal may send. It belongs to the session, not to the mounted pane,
 * so roles keep changing correctly while the terminal is parked.
 */
export class SessionControl {
  private published: PublishedSession | null = null;
  private hostUnsupported = false;
  private viewerUnavailable = false;
  private viewer: SessionViewer | null = null;
  private viewerRequested = false;
  /** Set between a successful takeover and the host publishing it. */
  private claimedFrom: { controller: SessionController | null } | null = null;
  private readonly replays = new Set<object>();
  /** Automatic replies produced before it was known whether this computer should answer. */
  private heldReplies: { data: string; replayed: boolean }[] = [];

  /** The size this computer's pane wants, whether or not it may apply it. */
  desired: TerminalDimensions | null = null;
  visible = false;
  takingControl = false;

  private pending: Promise<boolean> | null = null;
  private queue: string[] = [];
  /** Typed before it was known whether another computer is in control. */
  private early: string[] = [];
  /** The session had a record and no longer does, so nothing can receive input. */
  private ended = false;
  private deferredResize = false;
  private lastResizeKey: string | null = null;
  private disposed = false;

  constructor(private readonly options: SessionControlOptions) {
    makeObservable<
      SessionControl,
      'published' | 'hostUnsupported' | 'viewerUnavailable' | 'viewer' | 'claimedFrom'
    >(this, {
      published: observable.ref,
      hostUnsupported: observable,
      viewerUnavailable: observable,
      viewer: observable.ref,
      claimedFrom: observable.ref,
      desired: observable.ref,
      visible: observable,
      takingControl: observable,
      role: computed,
      isShared: computed,
      followsPane: computed,
      controllerLabel: computed,
      publishedSize: computed.struct,
      update: action,
      setVisible: action,
    });
  }

  get role(): SessionRole {
    if (!this.options.isRemote() || this.hostUnsupported || this.viewerUnavailable) {
      return 'unsupported';
    }
    if (!this.published || !this.viewer) return 'unknown';
    if (this.claimedFrom) return 'controller';
    const controller = this.published.controller;
    if (!controller) return 'unclaimed';
    return controller.viewerId === this.viewer.viewerId ? 'controller' : 'viewer';
  }

  get isShared(): boolean {
    return this.role !== 'unsupported';
  }

  /** Whether the xterm grid takes its size from this computer's pane or from the host. */
  get followsPane(): boolean {
    switch (this.role) {
      case 'unsupported':
      case 'unknown':
        return true;
      case 'unclaimed':
      case 'controller':
        return this.visible;
      case 'viewer':
        return false;
    }
  }

  /** The other computer's name while it is in control. */
  get controllerLabel(): string | null {
    return this.role === 'viewer' ? (this.published?.controller?.label ?? null) : null;
  }

  get publishedSize(): TerminalDimensions | null {
    return this.published ? { cols: this.published.cols, rows: this.published.rows } : null;
  }

  /** OSC 52 belongs to the controller. Replayed output must not overwrite the clipboard again. */
  get mayWriteClipboard(): boolean {
    if (!this.isShared) return true;
    return this.role === 'controller' && this.replays.size === 0;
  }

  /** Identity to attach to a start, only while the session is on screen. */
  get visibleViewer(): SessionViewer | undefined {
    return this.isShared && this.visible ? (this.viewer ?? undefined) : undefined;
  }

  /** Apply the host's latest record. Undefined when the session is not running. */
  update(session: PublishedSession | undefined): void {
    if (this.disposed) return;
    if (!session) {
      this.ended ||= this.published !== null;
      this.published = null;
      this.claimedFrom = null;
      return;
    }
    this.ended = false;
    const supported = session.controller !== undefined;
    this.hostUnsupported = !supported;
    if (supported) this.requestViewer();
    if (this.claimedFrom && !sameController(session.controller, this.claimedFrom.controller)) {
      this.claimedFrom = null;
    }
    // Records also change on every output chunk; only these fields matter here.
    const previous = this.published;
    if (
      !previous ||
      previous.cols !== session.cols ||
      previous.rows !== session.rows ||
      previous.startedAt !== session.startedAt ||
      !sameController(previous.controller, session.controller)
    ) {
      this.published = {
        cols: session.cols,
        rows: session.rows,
        startedAt: session.startedAt,
        controller: session.controller,
      };
    }
    this.settle();
  }

  /** The host is known not to support control, without a record for this session. */
  markUnsupported(): void {
    if (this.disposed || this.hostUnsupported) return;
    runInAction(() => {
      this.hostUnsupported = true;
    });
    this.settle();
  }

  /** Called when the terminal is mounted into, or parked away from, a visible pane. */
  setVisible(visible: boolean, paneSize?: TerminalDimensions): void {
    this.visible = visible;
    if (paneSize) this.desired = paneSize;
  }

  /** The pane's size changed. Sent only if this computer may set the session's size. */
  requestSize(cols: number, rows: number): void {
    runInAction(() => {
      this.desired = { cols, rows };
    });
    if (!this.isShared) {
      this.options.transport.resize(cols, rows);
      return;
    }
    this.requestViewer();
    if (this.pending) return; // compared with the size that was claimed once it settles
    if (!this.visible || this.role === 'viewer') {
      this.deferredResize = true;
      return;
    }
    this.sendResize({ cols, rows });
  }

  /**
   * Send input if it is allowed. Deliberate input from a viewer takes control first; anything
   * typed meanwhile waits behind it, so order is kept and nothing is sent twice. Input typed before
   * the first record waits for it, because it may belong to a session another computer controls.
   */
  sendInput(data: string, origin: InputOrigin = 'user'): void {
    const { transport } = this.options;
    if (!this.isShared) {
      this.sendEarly();
      transport.sendInput(data);
      return;
    }
    if (origin === 'reply') {
      this.sendReply(data);
      return;
    }
    if (origin === 'pointer') {
      if (this.role === 'controller') transport.sendInput(data);
      return;
    }
    if (origin === 'scroll') {
      transport.sendInput(data);
      return;
    }
    if (this.pending) {
      this.queue.push(data);
      return;
    }
    if (this.role === 'unknown' && !this.ended) {
      this.early.push(data);
      return;
    }
    if (this.role === 'controller' || this.role === 'unknown') {
      transport.sendInput(data);
      return;
    }
    this.queue.push(data);
    void this.takeControl();
  }

  /** Resolves true once this computer may type: immediately unless another one is in control. */
  takeControl(): Promise<boolean> {
    if (this.pending) return this.pending;
    if (this.role !== 'viewer' && this.role !== 'unclaimed') return Promise.resolve(true);
    runInAction(() => {
      this.takingControl = true;
    });
    this.pending = this.runTakeControl();
    return this.pending;
  }

  async uploadImage(image: SessionImage): Promise<Result<SessionImageUploadResult, SessionError>> {
    if (this.role === 'unknown' || !this.isShared) {
      return {
        success: false,
        error: { type: 'not-connected', message: 'The terminal is still connecting. Try again.' },
      };
    }
    return this.options.transport.uploadImage(image);
  }

  /** Marks retained output being written to xterm. Returns the function that ends it. */
  beginReplay(): () => void {
    const replay = {};
    this.replays.add(replay);
    return () => void this.replays.delete(replay);
  }

  /** The xterm was disposed, so it will not report the end of a replay it had started. */
  terminalDisposed(): void {
    this.replays.clear();
    this.setVisible(false);
  }

  dispose(): void {
    this.disposed = true;
    this.queue = [];
    this.early = [];
    this.heldReplies = [];
  }

  private sendEarly(): void {
    if (this.role === 'unknown' || this.early.length === 0) return;
    const early = this.early;
    this.early = [];
    for (const data of early) this.sendInput(data);
  }

  /**
   * Exactly one computer answers a program's queries. A shell asks within milliseconds of
   * starting, so an answer given before the first record arrives waits for it.
   */
  private sendReply(data: string): void {
    const replayed = this.replays.size > 0;
    if (this.role === 'unknown' || this.role === 'unclaimed') {
      if (this.heldReplies.length < MAX_HELD_REPLIES) this.heldReplies.push({ data, replayed });
    } else if (this.role === 'controller' && !replayed && !this.pending) {
      this.options.transport.sendInput(data);
    }
  }

  /** Call after anything that can change the role. */
  private settle(): void {
    this.sendEarly();
    this.reconcileSize();
    if (this.heldReplies.length === 0 || this.role === 'unknown' || this.role === 'unclaimed') {
      return;
    }
    const held = this.heldReplies;
    this.heldReplies = [];
    if (this.role === 'viewer') return;
    for (const { data, replayed } of held) {
      if (!replayed || !this.isShared) this.options.transport.sendInput(data);
    }
  }

  private async runTakeControl(): Promise<boolean> {
    const displaced = this.published?.controller ?? null;
    const size = this.desired ?? this.publishedSize;
    const viewer = this.viewer;
    let failure: unknown;
    try {
      if (!size || !viewer) throw new Error('The terminal is not connected');
      const result = await withTimeout(this.options.transport.takeControl({ ...size, viewer }));
      if (!result.success) failure = result.error;
    } catch (error) {
      // Yields, so `pending` is assigned before it is cleared below.
      await Promise.resolve();
      failure = error ?? new Error('Unknown failure');
    }

    const queued = this.queue;
    this.queue = [];
    this.pending = null;
    if (this.disposed) return false;
    runInAction(() => {
      this.takingControl = false;
      if (failure === undefined && sameController(this.published?.controller, displaced)) {
        this.claimedFrom = { controller: displaced };
      }
    });
    if (failure !== undefined) {
      log.warn('SessionControl: failed to take control', { error: failure });
      (this.options.onTakeControlFailed ?? notifyTakeControlFailed)(queued.length > 0);
      return false;
    }
    for (const data of queued) this.options.transport.sendInput(data);
    const desired = this.desired;
    if (desired && size && !sameSize(desired, size) && this.visible && this.role !== 'viewer') {
      this.sendResize(desired);
    }
    return true;
  }

  private sendResize(size: TerminalDimensions): void {
    this.deferredResize = false;
    this.lastResizeKey = this.resizeKey(size);
    this.options.transport.resize(size.cols, size.rows, this.viewer ?? undefined);
  }

  /**
   * Re-sends the pane's size when the host reports something else: the first claim, a resize that
   * was dropped before the process spawned, or a respawn. Once per spawn, controller and size,
   * so a host that keeps refusing is not hammered.
   */
  private reconcileSize(): void {
    const desired = this.desired;
    if (!desired || this.pending) return;
    if (!this.isShared) {
      if (!this.deferredResize) return;
      this.deferredResize = false;
      this.options.transport.resize(desired.cols, desired.rows);
      return;
    }
    if (!this.visible || this.claimedFrom) return;
    if (this.role === 'controller') {
      if (this.publishedSize && sameSize(this.publishedSize, desired)) return;
    } else if (this.role !== 'unclaimed') {
      return;
    }
    if (this.resizeKey(desired) === this.lastResizeKey) return;
    this.sendResize(desired);
  }

  private resizeKey(size: TerminalDimensions): string {
    const controller = this.published?.controller;
    const owner = controller ? `${controller.viewerId}@${controller.since}` : 'none';
    const as = this.viewer?.viewerId ?? 'anonymous';
    return `${this.published?.startedAt ?? '?'}:${owner}:${as}:${size.cols}x${size.rows}`;
  }

  private requestViewer(): void {
    if (this.viewerRequested) return;
    this.viewerRequested = true;
    (this.options.viewer ?? getSessionViewer)().then(
      (viewer) => {
        runInAction(() => {
          this.viewer = viewer;
        });
        this.settle();
      },
      (error: unknown) => {
        log.warn('SessionControl: viewer identity unavailable, session control is off', { error });
        runInAction(() => {
          this.viewerUnavailable = true;
        });
        this.settle();
      }
    );
  }
}

function sameController(
  left: SessionController | null | undefined,
  right: SessionController | null | undefined
): boolean {
  if (!left || !right) return left === right;
  return (
    left.viewerId === right.viewerId && left.since === right.since && left.label === right.label
  );
}

function sameSize(left: TerminalDimensions, right: TerminalDimensions): boolean {
  return left.cols === right.cols && left.rows === right.rows;
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), TAKE_CONTROL_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function notifyTakeControlFailed(hadInput: boolean): void {
  toast.error('Could not take control of this terminal', {
    id: 'terminal-take-control-failed',
    description: hadInput ? 'Your input was not sent. Type again to retry.' : 'Try again.',
  });
}
