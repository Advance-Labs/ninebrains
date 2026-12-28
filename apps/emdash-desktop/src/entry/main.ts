import { app, dialog } from 'electron';
import { IS_PROFILING } from '@core/primitives/app-identity/api/app-identity';
import { configureChromiumCommandLine } from '@main/host/chromium-command-line';
import { hasRemoteDebuggingSwitch } from '@main/host/release-guard';

// Packaged Electron does not set NODE_ENV, so environment-keyed defaults (such
// as the wire validation policy) would otherwise resolve to their development
// behavior. Set it before any other module loads so spawned workers inherit it.
if (app.isPackaged && !process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

// Electron consumes Chromium switches during initialization. Keep this call
// synchronous at module scope, before bootstrap's dynamic import crosses an
// event-loop boundary and `ready` may be emitted.
configureChromiumCommandLine({ commandLine: app.commandLine });

async function start(): Promise<void> {
  try {
    const { main } = await import('@main/bootstrap');
    await main();
  } catch (error) {
    try {
      const { enterSafeMode } = await import('@main/bootstrap/core/recovery');
      await enterSafeMode(error);
    } catch (recoveryError) {
      await app.whenReady();
      dialog.showErrorBox(
        'Something went wrong',
        `Ninebrains could not start recovery mode.\n\n${
          recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        }`
      );
    }
  }
}

// Ninebrains: software factory H-10 (C11). Decided at module scope, so a refused launch exits
// before `ready`: no window, no profile, no secrets.
if (
  app.isPackaged &&
  !IS_PROFILING &&
  hasRemoteDebuggingSwitch(process.argv, process.env, app.commandLine)
) {
  console.error('Ninebrains does not start with a remote-debugging switch.');
  app.exit(1);
} else {
  void start();
}
