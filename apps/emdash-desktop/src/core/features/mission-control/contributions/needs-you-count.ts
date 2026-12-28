import { useMissionRows } from '../browser/use-mission-rows';

/** Call only inside `observer` components. */
export function useNeedsYouCount(): number {
  return useMissionRows().rows.filter((row) => row.group === 'needs_you').length;
}
