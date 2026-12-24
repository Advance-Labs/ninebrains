import type { Result } from '@emdash/shared';
import type { IntegrationError } from '../integrations/types';

/** Canonical, provider-neutral issue shape. Providers map their vocabulary
 *  at the plugin edge; non-universal concepts stay optional. */
export type IssueData = {
  identifier: string;
  /** Override for compact UI display; null hides opaque provider ids. */
  displayIdentifier?: string | null;
  title: string;
  url?: string;
  description?: string;
  branchName?: string;
  status?: string;
  assignees?: string[];
  project?: string;
  updatedAt?: string;
};

/**
 * Inputs are normalized by the host before the plugin is invoked: `limit` is
 * defaulted and clamped, `searchTerm` is trimmed, and empty searches return
 * an empty list without a plugin call. Plugins may apply stricter API caps.
 */
export type IssueQueryOpts = {
  limit: number;
  /** Resolved repository URL, present when the descriptor requires it. */
  repositoryUrl?: string;
};

export type IssueSearchOpts = IssueQueryOpts & {
  /** Non-empty, trimmed search term. */
  searchTerm: string;
};

export type IssueGetOpts = {
  identifier: string;
  /** Resolved repository URL, present when the descriptor requires it. */
  repositoryUrl?: string;
};

/**
 * Everything the provider has on a single issue: the canonical fields plus
 * provider-specific enrichment (comments, activity, linked docs) formatted
 * as a markdown context string for agent prompts.
 */
export type IssueDetail = IssueData & {
  context?: string;
};

/**
 * Typed error channel for issue operations. Renderers branch on `type`
 * (reconnect prompt, retry-after, plain message); providers without richer
 * signals emit `generic`. Account-resolution failures are host concerns and
 * never originate from plugins.
 */
export type IssueError = IntegrationError;

export type IssueListResult = Result<IssueData[], IssueError>;

export type IssueGetResult = Result<IssueDetail, IssueError>;

/** Ninebrains J-03: reads the software factory's trust rule needs (GitHub only). */
export type IssueLabelOpts = { label: string; repositoryUrl?: string };

/** `actor` is a user's login; null for a ghost, a bot or any other non-user actor. */
export type IssueLabelEvent = { label: string; actor: string | null; at: number };
export type IssueEdit = { actor: string | null; at: number };

/** One issue's content with who labeled and edited it, read together. */
export type IssueHistory = {
  title: string;
  body: string;
  url: string;
  labels: IssueLabelEvent[];
  /** Title renames and body edits, deleted revisions included. */
  edits: IssueEdit[];
  /** False when the provider had more events than were read. */
  complete: boolean;
};

export type IssueCollaboratorPermission = 'admin' | 'write' | 'read' | 'none' | 'forbidden';
