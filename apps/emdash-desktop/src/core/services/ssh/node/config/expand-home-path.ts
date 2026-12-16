import { homedir } from 'node:os';

/**
 * Expands a leading `~`. `HOME` is usually unset on Windows, so fall back to the OS home directory
 * instead of producing a path from the drive root.
 */
export function expandHomePath(
  path: string,
  home: string = process.env.HOME || homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  if (path === '~') return home;
  if (path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\')))
    return `${home}${path.slice(1)}`;
  return path;
}
