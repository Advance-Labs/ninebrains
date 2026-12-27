import { arenaBrowserContributions } from '@core/features/arena/contributions/browser';
import { automationsBrowserContributions } from '@core/features/automations/contributions/browser';
import { conversationsBrowserContributions } from '@core/features/conversations/contributions/browser';
import { devPerfBrowserContributions } from '@core/features/dev-perf/contributions/browser';
import { editorBrowserContributions } from '@core/features/editor/contributions/browser';
import { escalationsBrowserContributions } from '@core/features/escalations/contributions/browser';
import { gatesBrowserContributions } from '@core/features/gates/contributions/browser';
import { intakeBrowserContributions } from '@core/features/intake/contributions/browser';
import { integrationsBrowserContributions } from '@core/features/integrations/contributions/browser';
import { landingBrowserContributions } from '@core/features/landing/contributions/browser';
import { lanesBrowserContributions } from '@core/features/lanes/contributions/browser';
import { libraryBrowserContributions } from '@core/features/library/contributions/browser';
import { machinesBrowserContributions } from '@core/features/machines/contributions/browser';
import { missionControlBrowserContributions } from '@core/features/mission-control/contributions/browser';
import { plannerBrowserContributions } from '@core/features/planner/contributions/browser';
import { projectsBrowserContributions } from '@core/features/projects/contributions/browser';
import { settingsBrowserContributions } from '@core/features/settings/contributions/browser';
import { skillsBrowserContributions } from '@core/features/skills/contributions/browser';
import { sourceControlBrowserContributions } from '@core/features/source-control/contributions/browser';
import { tasksBrowserContributions } from '@core/features/tasks/contributions/browser';
import { workbenchBrowserContributions } from '@core/features/workbench/contributions/browser';

export const featureViewRuntimes = [
  ...workbenchBrowserContributions.views,
  ...arenaBrowserContributions.views,
  ...automationsBrowserContributions.views,
  ...projectsBrowserContributions.views,
  ...settingsBrowserContributions.views,
  ...tasksBrowserContributions.views,
  ...lanesBrowserContributions.views,
  ...plannerBrowserContributions.views,
  ...missionControlBrowserContributions.views,
  ...landingBrowserContributions.views,
  ...intakeBrowserContributions.views,
  ...escalationsBrowserContributions.views,
] as const;

export const featureModalDefs = [
  ...conversationsBrowserContributions.modalDefs,
  ...devPerfBrowserContributions.modalDefs,
  ...editorBrowserContributions.modalDefs,
  ...integrationsBrowserContributions.modalDefs,
  ...libraryBrowserContributions.modalDefs,
  ...machinesBrowserContributions.modalDefs,
  ...projectsBrowserContributions.modalDefs,
  ...settingsBrowserContributions.modalDefs,
  ...skillsBrowserContributions.modalDefs,
  ...sourceControlBrowserContributions.modalDefs,
  ...tasksBrowserContributions.modalDefs,
  ...workbenchBrowserContributions.modalDefs,
  ...gatesBrowserContributions.modalDefs,
  ...missionControlBrowserContributions.modalDefs,
  ...landingBrowserContributions.modalDefs,
  ...intakeBrowserContributions.modalDefs,
  ...escalationsBrowserContributions.modalDefs,
] as const;
