import { readFileSync } from 'node:fs';
import { posix, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceServerLayout } from '../../../emdash-desktop/src/core/services/hosts/node/workspace-server/layout';
import { defaultSocketPath, managedLauncherPath } from './paths';

const home = '/home/dev user';
const desktop = workspaceServerLayout(home);
const toPosix = (path: string): string => path.split(sep).join('/');

// The desktop probes, starts and connects to paths that install.sh and the server create. Nothing
// else makes them agree.
describe('managed install root', () => {
  it('is the same in install.sh and the desktop', () => {
    const script = readFileSync(resolve(import.meta.dirname, '../../install.sh'), 'utf8');
    const roots = [...script.matchAll(/^root=\$HOME\/(.+?)\r?$/gm)].map((match) => match[1]);

    expect(roots).toHaveLength(1);
    expect(posix.join(home, roots[0] ?? '')).toBe(desktop.root);
  });

  it('is the same in the server defaults and the desktop', () => {
    expect(toPosix(defaultSocketPath(home))).toBe(desktop.socketPath);
    expect(toPosix(managedLauncherPath(home))).toBe(desktop.currentLauncher);
  });
});
