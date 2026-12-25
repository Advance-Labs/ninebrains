/** Owner: E-01 (escalations): the §3.1 lifecycle over `factory.db`. */
import { createEscalationLifecycle, type EscalationDeps } from '../../api/lifecycle';
import type { EscalationService } from '../../api/services';
import { createSqliteEscalationStore } from './store';

export function createEscalations(deps: EscalationDeps): EscalationService {
  return createEscalationLifecycle(deps, createSqliteEscalationStore(deps.config.stateDir));
}
