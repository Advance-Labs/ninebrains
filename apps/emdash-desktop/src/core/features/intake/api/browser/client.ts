import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { intakeContract, intakeDomain } from '../contract';

export type IntakeRpcClient = ContractClient<typeof intakeContract>;

export function getIntakeClient(): Promise<IntakeRpcClient> {
  return domainClient<IntakeRpcClient>(intakeDomain, intakeContract);
}
