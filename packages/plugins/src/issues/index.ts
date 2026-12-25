export { issuesPluginRegistry } from './registry';
export {
  defineIssuesPlugin,
  ISSUES_PLUGIN_CAPABILITIES,
  registerIssuesPluginBehavior,
  type IssuesCapabilities,
  type IssuesPluginDefinition,
  type IssuesPluginMetadata,
  type IssuesPluginProvider,
} from './plugin';
export type {
  IssueCollaboratorPermission,
  IssueData,
  IssueDetail,
  IssueEdit,
  IssueError,
  IssueGetOpts,
  IssueGetResult,
  IssueHistory,
  IssueLabelEvent,
  IssueLabelOpts,
  IssueListResult,
  IssueQueryOpts,
  IssueSearchOpts,
} from './types';
export type { IIssuesBehavior, IssuesDescriptor } from './capabilities/issues';
