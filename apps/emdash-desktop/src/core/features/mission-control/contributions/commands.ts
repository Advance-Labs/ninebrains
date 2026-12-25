import { MISSION_CONTROL_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { defineCommand } from '@core/primitives/commands/api';
import { keybinding } from '@core/primitives/keybindings/api';

export const toggleMissionControlCommand = defineCommand({
  id: 'app.toggleMissionControl',
  title: 'Toggle Mission Control',
  description: 'Show Mission Control, or go back to the previous view',
  category: 'General',
  // Attended sessions are terminals, so it must also fire while one has focus.
  keybinding: keybinding.fixed('Mod+Shift+M', { allowWhenTerminalFocused: true }),
});

/** Window scope. */
export const MISSION_CONTROL_COMMAND_DEFS: readonly (typeof toggleMissionControlCommand)[] =
  MISSION_CONTROL_ENABLED ? [toggleMissionControlCommand] : [];
