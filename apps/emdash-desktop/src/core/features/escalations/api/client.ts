import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { escalationsContract, escalationsDomain } from './contract';

export type EscalationsClient = ContractClient<typeof escalationsContract>;

export function getEscalationsClient(): Promise<EscalationsClient> {
  return domainClient<EscalationsClient>(escalationsDomain, escalationsContract);
}
