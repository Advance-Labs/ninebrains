import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { factoryHostContract, factoryHostDomain } from '../factory-host';

export type FactoryHostClient = ContractClient<typeof factoryHostContract>;

export function getFactoryHostClient(): Promise<FactoryHostClient> {
  return domainClient<FactoryHostClient>(factoryHostDomain, factoryHostContract);
}
