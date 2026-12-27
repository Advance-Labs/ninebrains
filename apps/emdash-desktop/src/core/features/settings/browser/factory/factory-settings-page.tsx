/** Ninebrains: Settings → Factory (V-04). Registered only with FACTORY_ENABLED. */
import { PageLayout } from '@emdash/ui/react/patterns';
import { toast } from '@emdash/ui/react/primitives';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { factoryBudgetsSchema } from '@core/features/brain/api/factory-budgets';
import { getIntakeClient } from '@core/features/intake/api/browser/client';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { FactorySettingsForm, type FactorySettingsFormProps } from './factory-settings-form';
import { HostSettingsSection } from './host-settings';

const queryKey = ['factory-intake-settings'];

export function FactorySettingsPage() {
  const queryClient = useQueryClient();
  const budgets = useAppSettingsKey('ninebrains.factoryBudgets');
  const intake = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await (await getIntakeClient()).settings({});
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });

  const onSave: FactorySettingsFormProps['onSave'] = async (settings) => {
    const result = await (await getIntakeClient()).saveSettings(settings);
    if (!result.success) {
      toast.error(result.error.message);
      return null;
    }
    queryClient.setQueryData(queryKey, result.data);
    return result.data;
  };

  return (
    <div className="space-y-8 pb-4">
      <PageLayout.Header
        sticky
        title="Factory"
        description="Which GitHub issues the software factory may work on."
      />
      {intake.error && <p className="text-sm text-foreground-error">{intake.error.message}</p>}
      {intake.data && (
        <FactorySettingsForm
          intake={intake.data}
          budgets={budgets.value ?? factoryBudgetsSchema.parse({})}
          onSave={onSave}
          onBudgets={budgets.update}
        />
      )}
      <HostSettingsSection />
    </div>
  );
}
