/**
 * C11 (software factory H-10): Chromium's DevTools endpoint would let any same-user process drive
 * the renderer and call its Wire clients, so a release build refuses to start with either switch.
 */
const SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe'] as const;
// Chromium also accepts one dash, and `/` on Windows.
const ARG = new RegExp(`^(--?|/)(${SWITCHES.join('|')})(=|$)`, 'i');

export function hasRemoteDebuggingSwitch(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  commandLine: { hasSwitch(name: string): boolean }
): boolean {
  const extra = env.ELECTRON_EXTRA_LAUNCH_ARGS?.split(/\s+/) ?? [];
  return (
    [...argv, ...extra].some((arg) => ARG.test(arg)) ||
    SWITCHES.some((name) => commandLine.hasSwitch(name))
  );
}
