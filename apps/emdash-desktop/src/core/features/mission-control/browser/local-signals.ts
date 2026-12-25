import { observable } from 'mobx';
import type { LocalTaskSignal } from '@core/features/escalations/api/schemas';

/**
 * The write point for E-05's local signals, in memory only (no store, no publish). Keyed by row id
 * (the task id).
 */
export const localSignals = observable.map<string, LocalTaskSignal>();
