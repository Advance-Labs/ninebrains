import type {
  SessionController,
  SessionImageUploadResult,
  SessionViewer,
} from '@emdash/core/primitives/session-control/api';
import type { Result } from '@emdash/shared';
import { toast } from '@emdash/ui/react/primitives';
import { action, computed, makeObservable, observable, runInAction, when } from 'mobx';
import type { TerminalDimensions } from '@core/features/terminals/api/browser/pty/pty-dimensions';
import { getSessionViewer } from '@core/features/terminals/api/browser/pty/session-viewer';
import type { InputOrigin } from '@core/features/terminals/api/browser/pty/terminal-input-origin';
import { log } from '@core/primitives/logging/browser/logger';

const TAKE_CONTROL_TIMEOUT_MS = 10_000;
const MAX_HELD_REPLIES = 32;
/** How long input may wait to learn who is in control. Later than this it would surprise. */
const MAX_HELD_MS = 10_000;
const MAX_HELD_CHARS = 100_000;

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
  /** Absent means running. */
  status?: 'starting' | 'running' | 'exited';
};

/**
 * What is known about the session's process.
 * - `waiting`: nothing current. It may be starting, or the host is out of reach, so whatever was
 *   known about who controls it may no longer be true.
 * - `running`: the latest record is current.
 * - `ended`: the host says it is not running.
 */
type SessionPhase = 'waiting' | 'running' | 'ended';

/**
 * Why input was thrown away.
 * - `unknown`: it was not known in time who controls the session.
 * - `too-much`: more than is safe to send later in one go.
 * - `disconnected`: the host went away before it could be sent.
 * - `not-running`: there is no process to receive it, or not the one it was typed into.
 */
export type InputDropReason = 'unknown' | 'too-much' | 'disconnected' | 'not-running';

/**
 * - `unsupported`: a local session or an older server. Everything behaves as if this class did
 *   not exist.
 * - `unknown`: a remote session without a current record, or whose viewer identity has not arrived.
 *   Input is held, never sent: somebody else may be in control.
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
  onInputDropped?: (reason: InputDropReason) => void;
  /** Asks the host again who is in control. */
  retry?: () => void;
}

/**
 * Decides what one shared terminal may send. It belongs to the session, not to the mounted pane,
 * so roles keep changing correctly while the terminal is parked.
 */
export class SessionControl {
  private phase: SessionPhase = 'waiting';
  /** The latest record. While `waiting` it may be out of date; only its size is still used. */
  private published: PublishedSession | null = null;
  private hostUnsupported = false;
  /** `startedAt` of the process that ended last, to recognise its record when it is repeated. */
  private endedAt: number | null = null;
  /** This app asked for a start whose process has not shown up yet. */
  private expectedStart: object | null = null;
  private expectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Finding out who is in control takes suspiciously long, or failed. */
  private stalled = false;
  private viewer: SessionViewer | null = null;
  private viewerRequest: 'idle' | 'requested' | 'failed' = 'idle';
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
  private attempt = 0;
  /** Typed while it could not be sent: control was unknown, or being taken. In order. */
  private held: string[] = [];
  private heldTimer: ReturnType<typeof setTimeout> | undefined;
  /** Held input was dropped, so what follows it is too: half a command is worse than none. */
  private refusing: InputDropReason | null = null;
  private deferredResize = false;
  private lastResizeKey: string | null = null;
  private disposed = false;

  constructor(private readonly options: SessionControlOptions) {
    makeObservable<
      SessionControl,
      'phase' | 'published' | 'hostUnsupported' | 'stalled' | 'viewer' | 'claimedFrom'
    >(this, {
      phase: observable,
      stalled: observable,
      published: observable.ref,
      hostUnsupported: observable,
      viewer: observable.ref,
      claimedFrom: observable.ref,
      desired: observable.ref,
      visible: observable,
      takingControl: observable,
      role: computed,
      isShared: computed,
      cannotTell: computed,
      followsPane: computed,
      controllerLabel: computed,
      publishedSize: computed.struct,
      update: action,
      disconnected: action,
      setStalled: action,
      expectStart: action,
      setVisible: action,
    });
  }

  get role(): SessionRole {
    const role = this.lastKnownRole;
    return role === 'unsupported' || this.phase === 'running' ? role : 'unknown';
  }

  /** May be out of date. For showing the terminal, never for deciding what to send. */
  private get lastKnownRole(): SessionRole {
    if (!this.options.isRemote() || this.hostUnsupported) return 'unsupported';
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
    switch (this.lastKnownRole) {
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

  /** Input is refused because it is not known who is in control, and may stay so without help. */
  get cannotTell(): boolean {
    return this.stalled && this.role === 'unknown' && this.phase !== 'ended';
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

  /**
   * Apply the host's latest record. Undefined when a current list does not have the session: one
   * that never had a record may still be starting, any other is over.
   */
  update(session: PublishedSession | undefined): void {
    if (this.disposed) return;
    if (!session) {
      if (this.published) this.end(this.published.startedAt);
      return;
    }
    if (session.status === 'exited') {
      this.end(session.startedAt);
      return;
    }
    if (session.status === 'starting') {
      // Its controller is not settled yet, and anything held was meant for the process before it.
      if (this.phase !== 'waiting' || this.published) this.forget('not-running');
      this.phase = 'waiting';
      this.published = null;
      this.startSeen();
      return;
    }
    const previous = this.published;
    if (previous && previous.startedAt !== session.startedAt) this.forget('not-running');
    if (previous?.startedAt !== session.startedAt) this.startSeen();
    this.phase = 'running';
    const supported = session.controller !== undefined;
    this.hostUnsupported = !supported;
    if (supported && this.viewerRequest === 'idle') this.requestViewer();
    if (this.claimedFrom && !sameController(session.controller, this.claimedFrom.controller)) {
      this.claimedFrom = null;
    }
    // Records also change on every output chunk; only these fields matter here.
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

  /**
   * The host's records are no longer current. Who controls the session can change meanwhile, so
   * nothing is sent until a new record arrives. The size stays, to avoid redrawing the terminal.
   */
  disconnected(): void {
    if (this.disposed) return;
    this.forget('disconnected');
    this.phase = 'waiting';
    this.hostUnsupported = false; // the server may be another version when it returns
  }

  /**
   * This app asked the host to start the session, which does nothing if it is running. Until the
   * new process shows up, input waits for it instead of being refused because the last one ended.
   */
  expectStart(start: Promise<unknown>): void {
    if (this.disposed || !this.isShared) return;
    clearTimeout(this.expectTimer);
    const expected = {};
    this.expectedStart = expected;
    if (this.phase === 'ended') this.phase = 'waiting';
    const giveUp = () => {
      if (this.expectedStart !== expected) return;
      this.startSeen();
      const endedAt = this.endedAt;
      if (this.phase === 'waiting' && !this.published && endedAt !== null) {
        runInAction(() => this.end(endedAt));
      }
    };
    start.then(() => {
      if (this.expectedStart === expected) this.expectTimer = setTimeout(giveUp, MAX_HELD_MS);
    }, giveUp);
  }

  setStalled(stalled: boolean): void {
    if (!this.disposed) this.stalled = stalled;
  }

  retryControl(): void {
    if (this.viewerRequest === 'failed') this.requestViewer();
    this.options.retry?.();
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
    if (this.viewerRequest === 'idle') this.requestViewer();
    if (this.pending) return; // compared with the size that was claimed once it settles
    const outdated = this.published !== null && this.phase !== 'running';
    if (!this.visible || this.role === 'viewer' || outdated) {
      this.deferredResize = true;
      return;
    }
    this.sendResize({ cols, rows });
  }

  /**
   * Send input if it is allowed. Deliberate input from a viewer takes control first; anything
   * typed meanwhile waits behind it, so order is kept and nothing is sent twice. Input also waits
   * while it is unknown who is in control. It is never sent because waiting took too long.
   */
  sendInput(data: string, origin: InputOrigin = 'user'): void {
    const { transport } = this.options;
    if (!this.isShared) {
      this.sendHeld();
      transport.sendInput(data);
      return;
    }
    switch (origin) {
      case 'reply':
        this.sendReply(data);
        return;
      case 'pointer':
      case 'scroll-keys':
        if (this.role === 'controller') transport.sendInput(data);
        return;
      case 'scroll':
        if (this.role !== 'unknown') transport.sendInput(data);
        return;
      case 'user':
        break;
    }
    if (this.phase === 'ended') {
      this.notifyDropped('not-running');
      return;
    }
    if (this.role === 'controller' && !this.pending) {
      transport.sendInput(data);
      return;
    }
    this.hold(data);
    if (this.role === 'unknown') {
      if (this.viewerRequest === 'failed') this.requestViewer();
    } else {
      void this.takeControl();
    }
  }

  /**
   * Resolves true once this computer may type. Waits a while if it is unknown who is in control,
   * and takes it if another computer is.
   */
  takeControl(): Promise<boolean> {
    if (this.pending) return this.pending;
    switch (this.role) {
      case 'unsupported':
      case 'controller':
        return Promise.resolve(true);
      case 'unknown':
        if (this.phase === 'ended') return Promise.resolve(false);
        if (this.viewerRequest === 'failed') this.requestViewer();
        return when(() => this.role !== 'unknown' || this.phase === 'ended', {
          timeout: MAX_HELD_MS,
        }).then(
          () => (this.disposed ? false : this.takeControl()),
          () => false
        );
      case 'unclaimed':
      case 'viewer':
        break;
    }
    runInAction(() => {
      this.takingControl = true;
    });
    const pending = this.runTakeControl();
    this.pending = pending;
    return pending;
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
    runInAction(() => this.forget(null));
    this.startSeen();
    this.disposed = true;
  }

  private hold(data: string): void {
    if (this.refusing) {
      this.notifyDropped(this.refusing);
      return;
    }
    this.held.push(data);
    if (this.held.reduce((total, part) => total + part.length, 0) > MAX_HELD_CHARS) {
      this.refuse('too-much');
      return;
    }
    // A takeover has its own time limit.
    if (this.pending || this.heldTimer !== undefined) return;
    this.heldTimer = setTimeout(() => {
      this.heldTimer = undefined;
      if (this.role !== 'unknown') {
        this.settle();
        return;
      }
      this.refuse('unknown');
      runInAction(() => {
        this.stalled = true;
      });
    }, MAX_HELD_MS);
  }

  private refuse(reason: InputDropReason): void {
    this.refusing = reason;
    this.takeHeld();
    this.notifyDropped(reason);
  }

  private takeHeld(): string[] {
    clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    const held = this.held;
    this.held = [];
    return held;
  }

  private sendHeld(): void {
    for (const data of this.takeHeld()) this.options.transport.sendInput(data);
  }

  private notifyDropped(reason: InputDropReason): void {
    (this.options.onInputDropped ?? notifyInputDropped)(reason);
  }

  private end(startedAt: number): void {
    let ended = true;
    if (this.expectedStart) {
      // The process before the one that was asked for, unless another end was already known.
      if (startedAt === this.endedAt) return;
      ended = this.endedAt !== null && this.phase === 'waiting' && !this.published;
    }
    // Without a record, anything held was typed after the start was asked for.
    if (ended || this.published) this.forget('not-running');
    if (ended) this.startSeen();
    this.endedAt = startedAt;
    this.published = null;
    this.phase = ended ? 'ended' : 'waiting';
  }

  private startSeen(): void {
    clearTimeout(this.expectTimer);
    this.expectedStart = null;
  }

  /**
   * Everything waiting to be sent belongs to a process or a connection that is gone, as does a
   * takeover in flight: `runTakeControl` ignores its result once it is no longer `pending`.
   */
  private forget(reason: InputDropReason | null): void {
    this.pending = null;
    this.takingControl = false;
    this.claimedFrom = null;
    this.heldReplies = [];
    this.refusing = null;
    if (this.takeHeld().length > 0 && reason) this.notifyDropped(reason);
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
    if (!this.pending && this.role !== 'unknown') {
      this.refusing = null;
      if (this.stalled) this.setStalled(false);
      if (this.role === 'controller' || !this.isShared) this.sendHeld();
      else if (this.held.length > 0) void this.takeControl();
    }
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
    clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    const attempt = (this.attempt += 1);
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

    // Abandoned, see `forget`. Another attempt may have started since.
    if (attempt !== this.attempt || !this.pending) return false;
    const queued = this.takeHeld();
    this.pending = null;
    this.refusing = null;
    runInAction(() => {
      this.takingControl = false;
      if (failure === undefined && sameController(this.published?.controller, displaced)) {
        this.claimedFrom = { controller: displaced };
      }
    });
    // A third computer took over around the same time. Typing again decides it.
    if (failure === undefined && this.role === 'viewer') failure = new Error('Control was lost');
    if (failure !== undefined) {
      log.warn('SessionControl: failed to take control', { error: failure });
      (this.options.onTakeControlFailed ?? notifyTakeControlFailed)(queued.length > 0);
      return false;
    }
    for (const data of queued) this.options.transport.sendInput(data);
    const desired = this.desired;
    if (desired && size && !sameSize(desired, size) && this.visible) {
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
    if (this.viewerRequest === 'requested') return;
    this.viewerRequest = 'requested';
    (this.options.viewer ?? getSessionViewer)().then(
      (viewer) => {
        runInAction(() => {
          this.viewer = viewer;
        });
        this.settle();
      },
      (error: unknown) => {
        // Without it this computer cannot tell whether it is in control. The next key asks again.
        log.warn('SessionControl: viewer identity unavailable', { error });
        this.viewerRequest = 'failed';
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

function notifyInputDropped(reason: InputDropReason): void {
  toast.error('Your input was not sent', {
    id: 'terminal-input-dropped',
    description: {
      unknown: 'Could not find out which computer controls this terminal. Try again in a moment.',
      'too-much':
        'It is too much to keep until this computer is in control. Take over first, then try again.',
      disconnected: 'The connection to the host was lost. Type again when it is back.',
      'not-running': 'Nothing is running in this terminal.',
    }[reason],
  });
}
