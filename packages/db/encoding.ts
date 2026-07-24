/**
 * The two encodings this database needs from JavaScript, rescued from the deleted recording
 * pipeline. Nothing here touches Drizzle or a connection — they are pure functions over values.
 */

/**
 * Deep-sanitise a value so it can safely become `jsonb`.
 *
 * `NaN` and `Infinity` are valid JavaScript numbers but are NOT valid JSON, and Postgres rejects
 * them from `jsonb`. One non-finite float anywhere in a mod payload now aborts the whole turn's
 * transaction — recording is on the request path — so the payload is normalised before it is ever
 * bound to a statement.
 *
 * `JSON.stringify` alone is not enough: it maps a *nested* `NaN` to `null` but **throws** on a
 * `BigInt`, and the driver may serialise the object itself rather than going through our
 * `stringify`. Normalising the value up front makes the result independent of who serialises it.
 */
export function jsonSafe(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return null
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value) ? value : null
    case 'bigint':
      // Beyond 2^53 a JSON number is lossy, so a string is the honest representation.
      return value.toString()
    case 'string':
    case 'boolean':
      return value
    case 'function':
    case 'symbol':
      return null
    default:
      break
  }
  const obj = value as object
  if (obj instanceof Date) return Number.isFinite(obj.getTime()) ? obj.toISOString() : null
  // A cycle would otherwise recurse until the stack dies, taking the request with it.
  if (seen.has(obj)) return null
  seen.add(obj)
  try {
    if (Array.isArray(obj)) return obj.map((v) => jsonSafe(v, seen))
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = jsonSafe(v, seen)
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

/**
 * Deterministic JSON: object keys sorted at every depth, non-finite numbers nulled.
 *
 * `configDigest` hashes this, and a run is identified by that digest — serialise the same
 * configuration with keys in a different order and the Sim silently starts a second run under a
 * configuration it never changed.
 *
 * Returns `null` (never throws) for anything unserialisable.
 */
export function stableStringify(value: unknown): string | null {
  try {
    return JSON.stringify(sortDeep(jsonSafe(value)))
  } catch {
    return null
  }
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src).sort()) out[k] = sortDeep(src[k])
    return out
  }
  return value
}
