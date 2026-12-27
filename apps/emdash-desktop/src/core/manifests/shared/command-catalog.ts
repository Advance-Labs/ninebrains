import { DEV_PERF_COMMAND_DEFS } from '@core/features/dev-perf/contributions/commands';
import { EDITOR_FILE_TREE_COMMAND_DEFS } from '@core/features/editor/contributions/commands';
import { GATES_COMMAND_DEFS } from '@core/features/gates/contributions/commands';
import { LANES_COMMAND_DEFS } from '@core/features/lanes/contributions/commands';
import { MISSION_CONTROL_COMMAND_DEFS } from '@core/features/mission-control/contributions/commands';
import { PLANNER_COMMAND_DEFS } from '@core/features/planner/contributions/commands';
import { SETTINGS_COMMAND_DEFS } from '@core/features/settings/contributions/commands';
import {
  TASK_COMMAND_DEFS,
  TASK_LIST_COMMAND_DEFS,
} from '@core/features/tasks/contributions/commands';
import { WORKBENCH_COMMAND_DEFS } from '@core/features/workbench/contributions/commands';
import { defineCommandCatalog } from '@core/primitives/commands/api';

export const COMMAND_CATALOG = defineCommandCatalog([
  ...DEV_PERF_COMMAND_DEFS,
  ...SETTINGS_COMMAND_DEFS,
  ...EDITOR_FILE_TREE_COMMAND_DEFS,
  ...WORKBENCH_COMMAND_DEFS,
  ...TASK_COMMAND_DEFS,
  ...TASK_LIST_COMMAND_DEFS,
  ...LANES_COMMAND_DEFS,
  ...GATES_COMMAND_DEFS,
  ...PLANNER_COMMAND_DEFS,
  ...MISSION_CONTROL_COMMAND_DEFS,
] as const);

export type CommandId = (typeof COMMAND_CATALOG.defs)[number]['id'];
