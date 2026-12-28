import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { missionControlContract, missionControlDomain } from '../contract';

export type MissionControlClient = ContractClient<typeof missionControlContract>;

export function getMissionControlClient(): Promise<MissionControlClient> {
  return domainClient<MissionControlClient>(missionControlDomain, missionControlContract);
}
