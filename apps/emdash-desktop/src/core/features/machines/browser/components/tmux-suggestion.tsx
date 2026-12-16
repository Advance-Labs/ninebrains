import { SettingsCard, SettingsRow } from '@emdash/ui/react/patterns';
import { Button, toast } from '@emdash/ui/react/primitives';
import type { HostSettingsViewState } from '../use-host-settings';

/** Shown while sessions on this machine would end with the workspace server. */
export function TmuxSuggestion({ update }: Pick<HostSettingsViewState, 'update'>) {
  const turnOn = async () => {
    try {
      await update({ tmux: true });
    } catch (error) {
      toast.error('Could not turn on tmux', {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };
  return (
    <SettingsCard>
      <SettingsRow
        label="Keep sessions running with tmux"
        description="tmux is off, so agents and terminals on this machine end when the workspace server restarts or updates. This applies to new sessions and needs tmux installed on the machine."
        control={
          <Button type="button" variant="primary" size="xs" onClick={() => void turnOn()}>
            Turn on
          </Button>
        }
      />
    </SettingsCard>
  );
}
