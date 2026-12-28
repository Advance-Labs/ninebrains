/** What the host checks read from the machine. Tests replace this. */
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tailnetStatusSchema, type TailnetStatus } from '../../api/monitor';
import type { HostConfig } from '../../api/services';

export interface HostProbes {
  diskFreeBytes(path: string): number;
  /** Null when `tailnet-status.json` is missing or unreadable. */
  tailnetStatus(): TailnetStatus | null;
  /** When the flag file appeared, or null. */
  rebootRequiredSince(): number | null;
  /** When the installed `versions.lock` was written, or null. */
  versionsLockAt(): number | null;
  devServerActive(): boolean;
  /** Rejects unless the URL answered 2xx. */
  request(url: string): Promise<void>;
}

/** O-01's layout. */
const HOST_PATHS = {
  rebootRequired: '/var/run/reboot-required',
  versionsLock: '/opt/ninebrains/versions/current/versions.lock',
  cgroup: '/sys/fs/cgroup/user.slice',
};
const DEV_UNIT = 'ninebrains-workspace-server.service';
const REQUEST_TIMEOUT_MS = 10_000;

const modifiedAt = (path: string): number | null =>
  statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;

/**
 * `nbfactory` cannot ask `dev`'s systemd, but the unit's cgroup is world-readable and exists only
 * while it runs: `user.slice/user-<uid>.slice/user@<uid>.service/app.slice/<unit>`.
 */
function unitRunning(userSlice: string): boolean {
  if (!existsSync(userSlice)) return false;
  return readdirSync(userSlice).some((slice) => {
    const uid = /^user-(\d+)\.slice$/.exec(slice)?.[1];
    return (
      uid !== undefined &&
      existsSync(join(userSlice, slice, `user@${uid}.service`, 'app.slice', DEV_UNIT))
    );
  });
}

export function hostProbes(config: HostConfig, paths = HOST_PATHS): HostProbes {
  return {
    diskFreeBytes(path) {
      const { bavail, bsize } = statfsSync(path);
      return bavail * bsize;
    },
    tailnetStatus() {
      try {
        const text = readFileSync(join(config.stateDir, 'tailnet-status.json'), 'utf8');
        return tailnetStatusSchema.parse(JSON.parse(text));
      } catch {
        return null; // counts as down
      }
    },
    rebootRequiredSince: () => modifiedAt(paths.rebootRequired),
    versionsLockAt: () => modifiedAt(paths.versionsLock),
    devServerActive: () => unitRunning(paths.cgroup),
    async request(url) {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`dead-man answered ${response.status}`);
    },
  };
}
