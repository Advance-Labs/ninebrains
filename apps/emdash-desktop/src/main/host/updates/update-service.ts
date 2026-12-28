import { existsSync, promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { Disposable } from '@emdash/shared/concurrency';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { app, net, powerMonitor } from 'electron';
import { updateEvents } from '@core/features/updates/node';
import { UPDATE_CHANNEL } from '@core/primitives/app-identity/api/app-identity';
import { IS_PROFILING } from '@core/primitives/app-identity/api/app-identity';
import { UPDATES_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { resolveAppVersion } from '@main/core/app/utils';
import { log } from '@main/lib/logger';
import {
  applyStagedUpdate,
  resolveMacBundlePath,
  spawnWindowsInstaller,
  sweepLeftoverUpdateDirs,
} from './apply';
import { downloadAndHash, type DownloadProgress } from './download';
import { fetchLatestRelease, resolveInstaller, type FeedFetcher } from './feed';
import {
  clearPendingUpdate,
  clearPendingMarkerSync,
  readPendingUpdate,
  stagedFilePath,
  sweepStagedInstallers,
  updatesRootDirectory,
  writePendingUpdate,
} from './staging';
import type { PendingUpdate, ReleaseInfo, ResolvedUpdate } from './types';
import { formatUpdaterError } from './utils';
import { compareVersions } from './version';

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const STARTUP_DELAY_MS = 30 * 1000; // 30 seconds
const INSTALL_RESTART_GUARD_TIMEOUT_MS = 2 * 60 * 1000;
// A single check must not hang the UI on "Checking…" forever if the feed never answers.
export const CHECK_TIMEOUT_MS = 20 * 1000; // 20 seconds
// A machine wake usually lands with the network still coming up; check shortly after, not at once.
export const RESUME_CHECK_DELAY_MS = 10 * 1000; // 10 seconds

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  lastCheck?: Date;
  nextCheck?: Date;
  currentVersion: string;
  availableVersion?: string;
  updateInfo?: ResolvedUpdate | ReleaseInfo;
  downloadProgress?: DownloadProgress;
  error?: string;
  rollbackVersion?: string;
  releaseNotes?: string;
}

export interface UpdateNotificationPublisher {
  available(version: string): void;
  downloaded(version: string): void;
  error(message: string): void;
}

const defaultFetcher: FeedFetcher = (input, init) =>
  net.fetch(input as string, init as RequestInit);

export class UpdateService implements Disposable {
  private updateState: UpdateState;
  private checkTimer?: NodeJS.Timeout;
  private currentCheckPromise: Promise<ReleaseInfo | null> | null = null;
  private initialized = false;
  private active = false;
  private installRequested = false;
  private installRestartGuardTimer?: NodeJS.Timeout;
  private pending?: PendingUpdate;
  private pendingWindowsInstaller?: string;
  private notificationPublisher?: UpdateNotificationPublisher;
  private readonly fetchImpl: FeedFetcher;
  private readonly handleSystemResume = (): void => this.onSystemResume();

  constructor(fetchImpl: FeedFetcher = defaultFetcher) {
    this.fetchImpl = fetchImpl;
    this.updateState = { status: 'idle', currentVersion: 'unknown' };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    this.updateState.currentVersion = await resolveAppVersion();

    if (import.meta.env.DEV || !app.isPackaged || !UPDATES_ENABLED) return;
    // Ninebrains: the profiling build is never auto-updated.
    if (IS_PROFILING) return;

    this.active = true;

    const relaunching = await this.applyPendingUpdateAtBoot().catch((error) => {
      log.error('Failed to apply a pending update at boot', { error: formatUpdaterError(error) });
      return false;
    });
    // Only once we know this process is staying: an in-place update leaves the previous bundle
    // beside the new one because a running app cannot delete the binary it is executing from.
    // By now that old bundle is no longer running, so it can finally go.
    if (!relaunching) await this.sweepLeftoverUpdateDirs();

    log.info('UpdateService initialized', {
      version: this.updateState.currentVersion,
      channel: UPDATE_CHANNEL,
    });

    this.scheduleNextCheck(STARTUP_DELAY_MS);
    // Re-check when the machine wakes: a laptop that slept for a day would otherwise wait up to an
    // hour for the next scheduled check. onSystemResume defers slightly for the network to return.
    powerMonitor.on('resume', this.handleSystemResume);
  }

  /** Bring the next check forward after a machine wake (network may still be coming up). */
  onSystemResume(): void {
    if (!this.active) return;
    this.scheduleNextCheck(RESUME_CHECK_DELAY_MS);
  }

  /** Best effort, and never fatal: leftovers only cost disk, and the next boot tries again. */
  private async sweepLeftoverUpdateDirs(): Promise<void> {
    // Windows keeps the staged installer past the marker clear (it is launched at exit), so the
    // first boot after an install removes it.
    if (process.platform === 'win32') {
      // A boot that just queued the staged installer (marker found at launch) is quitting to run
      // it: sweeping now would delete the installer before it is launched.
      if (this.pendingWindowsInstaller) return;
      await sweepStagedInstallers().catch((error) => {
        log.info('Could not sweep staged installers', { error: formatUpdaterError(error) });
      });
      return;
    }
    // macOS swaps the bundle in place and so has to leave the old one behind. The Linux AppImage
    // path renames its `.part` over the target, which removes it.
    if (process.platform !== 'darwin') return;
    try {
      await sweepLeftoverUpdateDirs(dirname(resolveMacBundlePath()));
    } catch (error) {
      log.info('Could not sweep leftover update directories', {
        error: formatUpdaterError(error),
      });
    }
  }

  setNotificationPublisher(publisher: UpdateNotificationPublisher): void {
    this.notificationPublisher = publisher;
  }

  /**
   * Runs at startup, before the UI is ready: if a fully verified update was staged on a previous
   * run, apply it in place and restart onto the new version. Returns true when a relaunch was
   * requested so the boot can stop before creating the main window.
   */
  private async applyPendingUpdateAtBoot(): Promise<boolean> {
    const pending = await readPendingUpdate();
    if (!pending) return false;

    try {
      return await this.installStagedUpdate(pending);
    } catch (error) {
      // Never keep retrying a staged artifact that failed to apply; the running app still works.
      log.error('Applying staged update failed; discarding it', {
        version: pending.version,
        error: formatUpdaterError(error),
      });
      await clearPendingUpdate();
      return false;
    }
  }

  /** Applies a staged update now. Returns true when a relaunch onto the new version was requested. */
  private installStagedUpdate(pending: PendingUpdate): Promise<boolean> {
    if (process.platform === 'win32') {
      this.queueWindowsInstall(pending);
      return Promise.resolve(false);
    }
    return applyStagedUpdate(pending)
      .then(() => clearPendingUpdate())
      .then(() => {
        log.info('Restarting onto applied update', { version: pending.version });
        setTimeout(() => {
          app.relaunch();
          app.exit(0);
        }, 100);
        return true;
      });
  }

  /**
   * Windows: remember the installer, drop the marker, and quit. The shutdown coordinator launches
   * it via launchQueuedWindowsInstaller() right before app.exit().
   */
  private queueWindowsInstall(pending: PendingUpdate): void {
    this.pending = pending;
    this.pendingWindowsInstaller = pending.stagedPath;
    clearPendingMarkerSync();
    app.quit();
  }

  /**
   * Windows cannot overwrite the running exe, so the staged installer is spawned detached as the
   * process exits. This must be called explicitly from the exit path: shutdown ends in app.exit(),
   * which never emits `will-quit`, so a `will-quit` hook silently never ran the installer.
   */
  launchQueuedWindowsInstaller(): void {
    const installer = this.pendingWindowsInstaller;
    if (!installer) return;
    this.pendingWindowsInstaller = undefined;
    // spawn() reports a missing file asynchronously, after app.exit() has already run, so check
    // first: otherwise a vanished installer makes the restart silently do nothing.
    if (!existsSync(installer)) {
      log.error('Staged Windows installer is missing; update not applied', { installer });
      return;
    }
    try {
      spawnWindowsInstaller(installer);
      // warn so it lands in the persisted log, which drops info lines.
      log.warn('Launched staged Windows installer', { installer });
    } catch (error) {
      log.error('Failed to launch the Windows installer', { error: formatUpdaterError(error) });
    }
  }

  private clearInstallGuard(): void {
    if (this.installRestartGuardTimer) {
      clearTimeout(this.installRestartGuardTimer);
      this.installRestartGuardTimer = undefined;
    }
  }

  private scheduleNextCheck(delay = CHECK_INTERVAL_MS): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.updateState.nextCheck = new Date(Date.now() + delay);
    this.checkTimer = setTimeout(() => {
      this.checkForUpdates().catch((error) => {
        log.error('Scheduled update check failed', { error: formatUpdaterError(error) });
      });
    }, delay);
  }

  async checkForUpdates(): Promise<ReleaseInfo | null> {
    if (!this.active) return null;
    if (this.currentCheckPromise) return this.currentCheckPromise;

    this.currentCheckPromise = this.performCheck().finally(() => {
      this.currentCheckPromise = null;
      this.scheduleNextCheck();
    });
    return this.currentCheckPromise;
  }

  private async performCheck(): Promise<ReleaseInfo | null> {
    if (this.updateState.status === 'error') {
      this.updateState.status = 'idle';
      this.updateState.error = undefined;
    }

    log.info('Checking for updates', {
      channel: UPDATE_CHANNEL,
      currentVersion: this.updateState.currentVersion,
    });

    this.updateState.status = 'checking';
    this.updateState.lastCheck = new Date();
    updateEvents.emit(undefined, { type: 'checking' });

    try {
      const release = await runWithTimeout(() => fetchLatestRelease(this.fetchImpl), {
        timeoutMs: CHECK_TIMEOUT_MS,
      });
      if (!release) return this.settleNoUpdate();

      // Only the signed digest decides what may download, so resolve it before announcing anything.
      // Failure here (bad signature, no local installer) surfaces below as no-update, never as an
      // update — the trust chain still fails closed.
      const resolved = await runWithTimeout(() => resolveInstaller(release, this.fetchImpl), {
        timeoutMs: CHECK_TIMEOUT_MS,
      });

      if (compareVersions(resolved.version, this.updateState.currentVersion) <= 0) {
        return this.settleNoUpdate();
      }

      this.updateState.status = 'available';
      this.updateState.availableVersion = resolved.version;
      this.updateState.updateInfo = resolved;
      this.updateState.releaseNotes = release.releaseNotes;
      updateEvents.emit(undefined, { type: 'available', version: resolved.version });
      this.publishNotification((publisher) => publisher.available(resolved.version));
      return release;
    } catch (error) {
      // A failed or timed-out check must never strand the UI on "Checking…". Dismiss silently and
      // let the scheduled retry try again; nothing in the check path downloads or applies anything.
      log.warn('Update check did not complete; dismissing', { error: formatUpdaterError(error) });
      return this.settleNoUpdate();
    }
  }

  /** No update to offer: return to idle and let the pill dismiss. Does not clear a staged update. */
  private settleNoUpdate(): null {
    this.updateState.status = 'idle';
    updateEvents.emit(undefined, { type: 'not-available' });
    return null;
  }

  async downloadUpdate(): Promise<void> {
    if (!this.active) throw new Error('Update service is not active');
    if (this.updateState.status === 'error' && this.updateState.availableVersion) {
      this.updateState.status = 'available';
    }

    const resolved = this.updateState.updateInfo as ResolvedUpdate | undefined;
    if (!resolved || !resolved.digest || !resolved.asset) {
      throw new Error(
        `Cannot download without a verified update (status "${this.updateState.status}")`
      );
    }

    this.updateState.status = 'downloading';
    updateEvents.emit(undefined, { type: 'downloading', version: resolved.version });

    try {
      const root = updatesRootDirectory();
      const stagedPath = stagedFilePath(root, resolved.digest.name);
      const downloaded = await downloadAndHash(
        resolved.asset.url,
        stagedPath,
        (progress, _rate) => {
          this.updateState.downloadProgress = progress;
          updateEvents.emit(undefined, { type: 'progress', ...progress });
        },
        this.fetchImpl
      );

      if (downloaded.sha256 !== resolved.digest.sha256) {
        // downloadAndHash only cleans up on transport errors; a signed-digest mismatch leaves a
        // poisoned file on disk that must not survive to be applied.
        await fs.rm(stagedPath, { force: true });
        throw new Error(
          `Downloaded ${resolved.asset.name} does not match the signed digest (expected ${resolved.digest.sha256}, got ${downloaded.sha256})`
        );
      }

      this.pending = await writePendingUpdate({
        version: resolved.version,
        artifactName: resolved.digest.name,
        sha256: downloaded.sha256,
        size: downloaded.bytes,
        requestedAt: new Date().toISOString(),
      });

      this.updateState.status = 'downloaded';
      this.updateState.rollbackVersion = this.updateState.currentVersion;
      this.updateState.downloadProgress = {
        bytesPerSecond: downloaded.bytes,
        percent: 100,
        transferred: downloaded.bytes,
        total: downloaded.bytes,
      };
      updateEvents.emit(undefined, { type: 'downloaded', version: resolved.version });
      this.publishNotification((publisher) => publisher.downloaded(resolved.version));
    } catch (error) {
      const errorMessage = formatUpdaterError(error);
      log.error('Update download failed', { error: errorMessage });
      this.updateState.status = 'error';
      this.updateState.error = errorMessage;
      if (this.updateState.availableVersion) {
        updateEvents.emit(undefined, { type: 'error', message: errorMessage });
        this.publishNotification((publisher) => publisher.error(errorMessage));
      }
      throw error;
    }
  }

  quitAndInstall(): void {
    if (!this.active) throw new Error('Update service is not active');
    if (this.installRequested) {
      log.info('quitAndInstall ignored: install already requested');
      return;
    }
    if (this.updateState.status !== 'downloaded') {
      throw new Error(
        `Cannot install update: status is "${this.updateState.status}", expected "downloaded"`
      );
    }

    this.installRequested = true;
    this.updateState.status = 'installing';
    updateEvents.emit(undefined, { type: 'installing' });

    log.info('Installing update', {
      fromVersion: this.updateState.currentVersion,
      toVersion: this.updateState.availableVersion,
    });

    const staged = this.pending;
    if (!staged) {
      this.rollbackInstall('pending update record was lost before install');
      return;
    }

    this.clearInstallGuard();
    this.installRestartGuardTimer = setTimeout(() => {
      this.rollbackInstall('install timed out before app restart; allowing retry');
    }, INSTALL_RESTART_GUARD_TIMEOUT_MS);

    setTimeout(() => {
      this.installStagedUpdate(staged)
        .then(() => this.clearInstallGuard())
        .catch((error) => {
          this.rollbackInstall(`install failed: ${formatUpdaterError(error)}`);
        });
    }, 250);
  }

  private rollbackInstall(reason: string): void {
    if (this.installRestartGuardTimer) {
      clearTimeout(this.installRestartGuardTimer);
      this.installRestartGuardTimer = undefined;
    }
    this.installRequested = false;
    this.updateState.status = 'downloaded';
    if (this.updateState.availableVersion) {
      updateEvents.emit(undefined, {
        type: 'downloaded',
        version: this.updateState.availableVersion,
      });
      this.publishNotification((publisher) =>
        publisher.downloaded(this.updateState.availableVersion!)
      );
    }
    log.error(reason);
  }

  async fetchReleaseNotes(): Promise<string | null> {
    return this.updateState.releaseNotes ?? null;
  }

  getState(): UpdateState {
    return { ...this.updateState };
  }

  get isInstallRequested(): boolean {
    return this.installRequested;
  }

  get isActive(): boolean {
    return this.active;
  }

  private publishNotification(publish: (publisher: UpdateNotificationPublisher) => void): void {
    if (!this.notificationPublisher) return;
    try {
      publish(this.notificationPublisher);
    } catch (error) {
      log.warn('Failed to publish update notification', { error });
    }
  }

  dispose(): void {
    powerMonitor.off('resume', this.handleSystemResume);
    if (this.checkTimer) {
      clearTimeout(this.checkTimer);
      this.checkTimer = undefined;
    }
    if (this.installRestartGuardTimer) {
      clearTimeout(this.installRestartGuardTimer);
      this.installRestartGuardTimer = undefined;
    }
  }
}

export const updateService = new UpdateService();
