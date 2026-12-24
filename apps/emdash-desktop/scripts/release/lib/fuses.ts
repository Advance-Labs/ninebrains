import type { Configuration } from 'electron-builder';

/**
 * C11 (software factory H-10): fuses for release builds, so same-user code cannot execute inside
 * desktop main, which holds tokens and keys.
 *
 * `runAsNode` stays ON, a known gap: the wire workers use `child_process.fork` (which throws with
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
