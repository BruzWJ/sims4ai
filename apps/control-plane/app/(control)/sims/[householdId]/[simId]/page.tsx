/**
 * /sims/[householdId]/[simId] — THE LIFE. A Server Component; all navigation state lives in
 * searchParams, so the whole page is one server render with no client store.
 *
 * Resolution follows the owner decision: resolve by the STABLE `sim_id` within this account's owned
 * Sims (tenancy proved in SQL, never in the page). 0 → notFound(); >1 (one account, two game
 * installs sharing a sim_id) → a small disambiguation list; 1 → if the Sim's CURRENT household_id
 * differs from the readable `[householdId]` prefix, redirect() to the canonical URL — an old link
 * after a marriage or move-out lands on the right life instead of 404ing. The prefix is a checkable
 * label, never the lookup key.
 */
import { headers } from 'next/headers'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'

import { LifeBreadcrumbs } from '../../../../../components/life/breadcrumbs'
import { LifeGrid } from '../../../../../components/life/life-grid'
import { LifeHeader } from '../../../../../components/life/life-header'
import { MemoryRail } from '../../../../../components/life/memory-rail'
import { Minimap } from '../../../../../components/life/minimap'
import { TurnList, type LifeView } from '../../../../../components/life/turn-list'
import { lifeHref, lifeQueryHref } from '../../../../../components/life/routes'
import { getSessionUser } from '../../../../../lib/better-auth'
import {
  getLifeGrid, getLifeHeader, getLifeMinimap, getMemories, getSegmentBoundaries,
  listTurns, resolveSim, type ResolvedSim,
} from '../../../../../lib/life'
import { db } from '../../../../../../../packages/db/index'

export const metadata = { title: 'Life · Sims4AI control plane' }

const VIEWS: { id: LifeView; label: string; blurb: string }[] = [
  { id: 'story', label: 'Story', blurb: 'The narrated chain — refusals collapsed, never hidden.' },
  { id: 'turns', label: 'Turns', blurb: 'Every row, expanded, with its dispatch and model signal.' },
  { id: 'ledger', label: 'Ledger', blurb: 'Machinery-first — outcome, status, error, latency.' },
]

export default async function LifePage({
  params,
  searchParams,
}: {
  params: Promise<{ householdId: string; simId: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { householdId, simId } = await params
  const sp = normalize(await searchParams)
  const userId = await getSessionUser(
    new Request('http://control.local/', { headers: await headers() }),
  )
  if (userId === null) notFound()

  const resolved = await resolveSim(db, userId, simId)
  if (resolved.length === 0) notFound()
  if (resolved.length > 1) return <Disambiguation sims={resolved} />
  const sim = resolved[0]!
  // Household is mutable; a stale prefix redirects to canonical rather than 404ing (GitHub repo
  // transfer semantics). Resolution already succeeded by sim_id, so no data is re-fetched.
  if (sim.householdId !== householdId) redirect(lifeHref(sim.householdId, simId))

  const view: LifeView = sp.view === 'turns' || sp.view === 'ledger' ? sp.view : 'story'
  // Every id/window param is a bigint headed for a `::bigint` cast — reject anything non-numeric
  // here, so a hand-typed `?from=abc` is ignored rather than throwing a 500 in Postgres.
  const from = numeric(sp.from)
  const to = numeric(sp.to)
  const cursor = numeric(sp.cursor)

  // Canonical params for link-building: malformed values dropped and the default view omitted, so
  // no control ever re-propagates garbage or a redundant default. Paging is one-directional (always
  // older from the newest); returning to a newer page is the browser Back button, which keeps the
  // keyset stable and sidesteps the ambiguity of a single directional `hasMore`.
  const linkParams: Record<string, string | undefined> = {
    view: view === 'story' ? undefined : view,
    from: from ?? undefined,
    to: to ?? undefined,
    cursor: cursor ?? undefined,
  }

  const [header, boundaries, grid, memories, page] = await Promise.all([
    getLifeHeader(db, userId, simId),
    getSegmentBoundaries(db, userId, simId),
    getLifeGrid(db, userId, simId),
    getMemories(db, userId, simId),
    listTurns(db, userId, simId, { from, to, cursor, limit: 50 }),
  ])
  if (header === null) notFound()

  // The minimap covers the active window if one is set, else the whole life.
  const range =
    from !== null && to !== null
      ? { minId: from, maxId: to }
      : header.minId !== null && header.maxId !== null
        ? { minId: header.minId, maxId: header.maxId }
        : null
  const buckets = range === null ? [] : await getLifeMinimap(db, userId, simId, range)

  const windowed = from !== null || to !== null

  return (
    <div className="flex flex-col gap-6">
      <LifeBreadcrumbs
        trail={[
          { label: 'Sims', href: '/sims' },
          { label: header.householdName, href: `/sims/${encodeURIComponent(header.householdId)}` },
          { label: header.simName ?? 'Unnamed Sim' },
        ]}
      />

      <LifeHeader header={header} />

      <LifeGrid householdId={householdId} simId={simId} params={linkParams} days={grid} />

      {range !== null && <Minimap buckets={buckets} range={range} boundaries={boundaries} memories={memories} />}

      {/* View switcher + window state — all URL-driven, so the page stays one server render. */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border p-0.5 text-xs">
            {VIEWS.map((v) => {
              const active = v.id === view
              return (
                <Link
                  key={v.id}
                  href={lifeQueryHref(householdId, simId, linkParams, { view: v.id, cursor: null, dir: null })}
                  className={
                    active
                      ? 'rounded-md bg-primary px-3 py-1 font-medium text-primary-foreground'
                      : 'rounded-md px-3 py-1 text-muted-foreground hover:text-foreground'
                  }
                >
                  {v.label}
                </Link>
              )
            })}
          </div>
          {windowed && (
            <Link
              href={lifeQueryHref(householdId, simId, linkParams, { from: null, to: null, cursor: null, dir: null })}
              className="rounded-md border px-2.5 py-1 text-xs hover:bg-muted"
            >
              Zoomed to #{from ?? '…'}–#{to ?? '…'} · show whole life ✕
            </Link>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {VIEWS.find((v) => v.id === view)!.blurb} Showing up to 50 turns of {header.turns} —
          ordering is turn id, never sim time.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <TurnList
          householdId={householdId}
          simId={simId}
          params={linkParams}
          view={view}
          rows={page.rows}
          hasMore={page.hasMore}
          boundaries={boundaries}
        />
        <div className="lg:sticky lg:top-6 lg:self-start">
          <MemoryRail householdId={householdId} simId={simId} memories={memories} />
        </div>
      </div>
    </div>
  )
}

/* ─── >1: the two-install disambiguation ────────────────────────────────────── */

function Disambiguation({ sims }: { sims: ResolvedSim[] }) {
  return (
    <div className="flex flex-col gap-4">
      <LifeBreadcrumbs trail={[{ label: 'Sims', href: '/sims' }, { label: 'Which life?' }]} />
      <div className="rounded-xl border border-dashed p-6">
        <h1 className="font-heading text-base font-medium">Two lives share this Sim id</h1>
        <p className="mt-2 max-w-xl text-sm text-muted-foreground">
          You have more than one game install whose saves happen to share this <code>sim_id</code>.
          They are separate lives — pick the one you mean.
        </p>
        <ul className="mt-4 flex flex-col gap-2">
          {sims.map((s) => (
            <li key={`${s.playerId} ${s.simId}`}>
              <Link
                href={lifeHref(s.householdId, s.simId)}
                prefetch={false}
                className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm hover:bg-muted"
              >
                <span className="font-medium">{s.simName ?? 'Unnamed Sim'}</span>
                <span className="text-xs text-muted-foreground">
                  {s.householdName} · <span className="font-mono">{s.playerId}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function normalize(
  sp: Record<string, string | string[] | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(sp)) out[key] = Array.isArray(value) ? value[0] : value
  return out
}

/** A bigint id param, or null if absent/non-numeric — the guard before any `::bigint` cast. */
function numeric(value: string | undefined): string | null {
  return value !== undefined && /^\d+$/.test(value) ? value : null
}
