/**
 * R5-4 (software factory H-10): proof that a person is at this computer, asked by desktop main
 * before a trust action (resume dispatch, start a proposal, edit maintainers, send a draft). The
 * renderer can be driven by same-user code, so only main-side handlers may call this.
 */
import { BrowserWindow, systemPreferences } from 'electron';

export interface PresenceDeps {
  platform: NodeJS.Platform;
  canPromptTouchID(): boolean;
  /** Rejects unless the person authenticates. */
  promptTouchID(reason: string): Promise<void>;
  typedConfirm(reason: string): Promise<boolean>;
}

const CONFIRM_WORD = 'confirm';

const electronDeps: PresenceDeps = {
  platform: process.platform,
  canPromptTouchID: () => systemPreferences.canPromptTouchID(),
  promptTouchID: (reason) => systemPreferences.promptTouchID(reason),
  typedConfirm,
};

/** `reason` completes "Ninebrains is trying to …". Anything but success is `false`. */
export async function confirmPresence(
  reason: string,
  deps: PresenceDeps = electronDeps
): Promise<boolean> {
  try {
    if (deps.platform === 'darwin' && deps.canPromptTouchID()) {
      await deps.promptTouchID(reason);
      return true;
    }
    return await deps.typedConfirm(reason);
  } catch {
    return false;
  }
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

/**
 * Its own main-owned window: no preload, no IPC, nothing the app renderer can reach. The page
 * reports what was typed through its title.
 */
function typedConfirm(reason: string): Promise<boolean> {
  const window = new BrowserWindow({
    width: 440,
    height: 240,
    title: 'Confirm it is you',
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const html = `<!doctype html><meta charset="utf-8"><title>Confirm it is you</title>
<body style="font:14px system-ui;padding:16px">
<p>Ninebrains is trying to ${escapeHtml(reason)}.</p>
<p>Type <b>${CONFIRM_WORD}</b> and press Enter. Close this window to refuse.</p>
<form onsubmit="event.preventDefault();document.title='typed:'+this.word.value">
<input name="word" autofocus autocomplete="off"></form>`;

  return new Promise((resolve) => {
    window.on('closed', () => resolve(false));
    window.on('page-title-updated', (_event, title) => {
      if (!title.startsWith('typed:')) return;
      resolve(title.slice('typed:'.length).trim().toLowerCase() === CONFIRM_WORD);
      window.destroy();
    });
    window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch(() => window.destroy());
  });
}
