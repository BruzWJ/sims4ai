/**
 * The life-surface URLs, built in one place so server pages and the client roster encode segments
 * identically. Household is a READABLE prefix, never the lookup key — the life page resolves by
 * `sim_id` and redirects when the prefix is stale. Every segment is encoded: game ids are arbitrary
 * strings and an unescaped slash would address a different route.
 */
export const householdHref = (householdId: string): string =>
  `/sims/${encodeURIComponent(householdId)}`

export const lifeHref = (householdId: string, simId: string): string =>
  `${householdHref(householdId)}/${encodeURIComponent(simId)}`

export const turnHref = (
  householdId: string,
  simId: string,
  decisionId: string,
  query?: string,
): string =>
  `${lifeHref(householdId, simId)}/turn/${encodeURIComponent(decisionId)}${query ? `?${query}` : ''}`

/**
 * Merge a searchParams patch onto the current ones and return a query string (no leading `?`). A
 * `null` in the patch deletes that key. This is how every zoom/page/view control on the life page
 * stays a plain link — all navigation state is in the URL, so the page is one server render.
 */
export function mergeQuery(
  current: Record<string, string | undefined>,
  patch: Record<string, string | null>,
): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(current)) {
    if (value !== undefined) params.set(key, value)
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) params.delete(key)
    else params.set(key, value)
  }
  return params.toString()
}

/** The life route with a merged searchParams patch applied — the href every zoom/page control uses. */
export function lifeQueryHref(
  householdId: string,
  simId: string,
  current: Record<string, string | undefined>,
  patch: Record<string, string | null>,
): string {
  const query = mergeQuery(current, patch)
  const base = lifeHref(householdId, simId)
  return query ? `${base}?${query}` : base
}
