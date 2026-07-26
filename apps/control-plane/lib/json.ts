/**
 * The one defensive coercion for `unknown` jsonb / parsed text, shared by every reader of it.
 *
 * Arrays are records in JavaScript and are deliberately NOT accepted: every caller goes on to read
 * a named key, and an array would answer `undefined` for all of them instead of saying it is the
 * wrong shape. There is nothing else in this module on purpose — it must stay importable from a
 * React component without dragging a dependency along.
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
