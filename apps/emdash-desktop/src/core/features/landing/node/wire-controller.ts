import { err, type Result } from '@emdash/shared';
import { createController, type Controller } from '@emdash/wire/rpc';
import { landingContract, type LandingError, type LandingRepoStatus } from '../api';

export interface LandingWireService {
  status(): Promise<Result<{ repos: LandingRepoStatus[] }, LandingError>>;
}

/** Stub until K wires the real service. */
export const unavailableLandingWireService: LandingWireService = {
  status: async () => err({ type: 'unavailable', message: 'Factory landing is not available.' }),
};

export function createLandingWireController(service: LandingWireService): Controller {
  return createController(landingContract, {
    status: () => service.status(),
  });
}
