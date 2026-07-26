/**
 * The life-surface URLs, built in one place so every page encodes segments identically. Household
 * is a READABLE prefix, never the lookup key — the life page resolves by `sim_id` and redirects
 * when the prefix is stale. Every segment is encoded: game ids are arbitrary strings and an
 * unescaped slash would address a different route.
 */

/**
 * NOT exported, and there is no page at this path: the roster at /sims lists every household, so a
 * household has no screen of its own to link to. It survives only as the prefix `lifeHref` builds.
 */
const householdPrefix = (householdId: string): string =>
  `/sims/${encodeURIComponent(householdId)}`

export const lifeHref = (householdId: string, simId: string): string =>
  `${householdPrefix(householdId)}/${encodeURIComponent(simId)}`

/**
 * A turn is `?turn=<id>` ON the life page, not a route of its own — the panel opens beside the list
 * rather than replacing it. `tab=turns` rides along so the link works from anywhere, including the
 * memory rail on the info tab, and the URL stays as citeable on a cold load as the old route was:
 * a bare `?turn=8412` resolves to that turn with its panel open.
 *
 * `patch` is for callers that must also move the window — the memory rail jumps to an anchor that
 * is usually outside the current day zoom, so it clears `from`/`to`/`cursor`.
 */
export const turnHref = (
  householdId: string,
  simId: string,
  current: Record<string, string | undefined>,
  decisionId: string,
  patch: Record<string, string | null> = {},
): string =>
  lifeQueryHref(householdId, simId, current, { tab: 'turns', turn: decisionId, ...patch })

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
