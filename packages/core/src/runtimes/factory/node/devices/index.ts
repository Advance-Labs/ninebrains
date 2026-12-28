/** Owner: N-04 (devices and pairing). The rules are `api/device-lifecycle.ts`; this adds storage. */
import { createDeviceLifecycle } from '../../api/device-lifecycle';
import type { DeviceService, ServiceDeps, Verifier } from '../../api/services';
import { createSqliteDeviceStore } from './store';

export const createDevices = (deps: ServiceDeps & { verifier: Verifier }): DeviceService =>
  createDeviceLifecycle({ ...deps, store: createSqliteDeviceStore(deps.config.stateDir) });
