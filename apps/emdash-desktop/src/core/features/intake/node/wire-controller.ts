import { err } from '@emdash/shared';
import { createController, type Controller } from '@emdash/wire/rpc';
import { intakeContract, type IntakeError } from '../api';
import type { IntakeService } from './intake-service';

export type IntakeWireService = Pick<
  IntakeService,
  'settings' | 'saveSettings' | 'proposal' | 'startProposal'
>;

const unavailable = async () =>
  err<IntakeError>({ type: 'unavailable', message: 'The factory is off.' });

/** With `FACTORY_ENABLED` off, no service is built. */
export function createIntakeWireController(service: IntakeWireService | undefined): Controller {
  return createController(intakeContract, {
    settings: () => service?.settings() ?? unavailable(),
    saveSettings: (input) => service?.saveSettings(input) ?? unavailable(),
    proposal: (input) => service?.proposal(input) ?? unavailable(),
    startProposal: (input) => service?.startProposal(input) ?? unavailable(),
  });
}
