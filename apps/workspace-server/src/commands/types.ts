import type { WorkspaceServerConfig } from '../config';

/** A long-running command returns a handle; the entry point disposes it on SIGINT or SIGTERM. */
export type FactoryCommand = (
  config: WorkspaceServerConfig
) => Promise<{ dispose(): Promise<void> } | void>;
