/**
 * The catalog stores Unix milliseconds; app tables store text, either ISO or SQLite's
 * `CURRENT_TIMESTAMP` form (UTC, no zone marker).
 */
export function textToMillis(value: string): number {
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const millis = Date.parse(iso);
  return Number.isNaN(millis) ? 0 : millis;
}

export function millisToText(value: number): string {
  return new Date(value).toISOString();
}
