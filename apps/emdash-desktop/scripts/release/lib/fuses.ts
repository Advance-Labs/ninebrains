import type { Configuration } from 'electron-builder';

/**
 * C11 (software factory H-10): fuses for release builds, against same-user code reaching the
 * tokens and keys desktop main holds.
 *
 * C11 IS STILL OPEN (owner: H-11). `runAsNode` stays ON, so same-user code can run its own
 * JavaScript under this binary's code identity, and can likely read the safeStorage Keychain item.
 * It stays on because the wire workers use `child_process.fork` (which throws with
 * the fuse off), and the Claude/Codex ACP adapters, brain-mcp and the Brain TUI all run this
 * binary with `ELECTRON_RUN_AS_NODE=1` so users need no global Node. Turn it off once workers use
 * `utilityProcess` and the others have another Node to run on.
 */
export const RELEASE_FUSES = {
  // Encrypt Chromium's on-disk cookie store (in-app browser logins) with OS-level keys, like
  // Chrome does. One-way: never disable once shipped or existing cookie stores become unreadable.
  enableCookieEncryption: true,
  runAsNode: true,
  enableNodeOptionsEnvironmentVariable: false,
  // Also stops SIGUSR1 from opening the inspector.
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
} satisfies Configuration['electronFuses'];
