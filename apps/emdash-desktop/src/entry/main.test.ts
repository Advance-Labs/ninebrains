import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: {
    commandLine: { hasSwitch: () => false },
    isPackaged: false,
    exit: vi.fn(),
    whenReady: vi.fn(async () => {}),
  },
  bootstrapMain: vi.fn(async () => {}),
  events: [] as string[],
}));

vi.mock('electron', () => ({
  app: mocks.app,
  dialog: {
    showErrorBox: vi.fn(),
  },
}));

vi.mock('@main/host/chromium-command-line', () => ({
  configureChromiumCommandLine: vi.fn(() => {
    mocks.events.push('configure-command-line');
  }),
}));

vi.mock('@main/bootstrap', () => {
  mocks.events.push('import-bootstrap');
  return {
    main: mocks.bootstrapMain.mockImplementation(async () => {
      mocks.events.push('run-bootstrap');
    }),
  };
});

beforeEach(() => {
  vi.resetModules();
  mocks.app.isPackaged = false;
  mocks.app.exit.mockClear();
  mocks.bootstrapMain.mockClear();
  mocks.events.length = 0;
});

it('configures Chromium before asynchronously importing bootstrap', async () => {
  await import('./main');
  await vi.waitFor(() => expect(mocks.bootstrapMain).toHaveBeenCalledOnce());

  expect(mocks.events).toEqual(['configure-command-line', 'import-bootstrap', 'run-bootstrap']);
});

it('refuses a packaged launch with a remote-debugging switch before bootstrap (C11)', async () => {
  mocks.app.isPackaged = true;
  vi.stubEnv('ELECTRON_EXTRA_LAUNCH_ARGS', '--remote-debugging-pipe');
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await import('./main');

  expect(mocks.app.exit).toHaveBeenCalledWith(1);
  expect(mocks.bootstrapMain).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
