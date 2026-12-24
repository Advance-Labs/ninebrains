import type { FleetInput } from '@emdash/core/runtimes/factory/api';
import { observable } from 'mobx';

/**
 * The write point for E-05's local signals, in memory only (no store, no publish). Keyed by row id
 * (the task id).
 */
export const localSignals = {
  stalls: observable.map<string, 'first' | 'second'>(),
  escalations: observable.map<string, FleetInput['escalations']>(),
};
