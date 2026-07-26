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
 *
 * ─── ONE PAGE, TWO TABS, NO TURN ROUTE ──────────────────────────────────────
 * This page used to render everything at once — identity, lifetime totals, day grid, minimap, turn
 * list and memory rail stacked down one column — and then hand off to a SEPARATE route to read a
 * single turn. Both halves of that were wrong: nothing on the screen fit, and reading a turn threw
 * away the list you were reading it from.
 *
 *   `?tab=info` (default) — identity, lifetime totals, minimap, and everything the Sim wrote.
 *   `?tab=turns`          — the day grid (the window filter), the narrated chain, and the panel for
 *                           `?turn=<id>` beside it. The pair is one fixed-height row: each column
 *                           scrolls inside itself, so opening a turn never moves the list.
 *
 * A bare `?turn=8412` implies the turns tab, which is what keeps the deleted route's one genuinely
 * valuable property: a turn is still citeable from a cold URL.
 *
 * Each tab fetches only what it shows. The heavy reads — `listTurns`, `getTurn` — are the ones the
 * info tab skips entirely.
 */
import { headers } from 'next/headers'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'

import { LifeBreadcrumbs } from '../../../../../components/life/breadcrumbs'
import { LifeGrid } from '../../../../../components/life/life-grid'
import { LifeIdentity, LifeStats } from '../../../../../components/life/life-header'
import { LifeTabs, type LifeTab } from '../../../../../components/life/life-tabs'
import { MemoryRail } from '../../../../../components/life/memory-rail'
import { Minimap } from '../../../../../components/life/minimap'
import { TurnList } from '../../../../../components/life/turn-list'
import { TurnPane } from '../../../../../components/life/turn-pane'
import { lifeHref, lifeQueryHref } from '../../../../../components/life/routes'
import { simSettings } from '../../../../../components/sims/settings'
import { SimControls } from '../../../../../components/sims/sim-controls'
import { getSessionUser } from '../../../../../lib/better-auth'
import { getSim } from '../../../../../lib/control'
import {
  getLifeGrid, getLifeHeader, getLifeMinimap, getMemories, getSegmentBoundaries,
  getSiblingDecisionId, getTurn, listTurns, resolveSim,
  type MemoriesView, type ResolvedSim, type TurnDetail, type TurnPage,
} from '../../../../../lib/life'
import { db } from '../../../../../../../packages/db/index'

export const metadata = { title: 'Life · Sims4AI control plane' }

/** Nothing fetched for the tab that does not show it — the shapes its components still expect. */
const NO_MEMORIES: MemoriesView = { rows: [], currentSoulId: null }
const NO_TURNS: TurnPage = { rows: [], hasMore: false }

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

  // Every id/window param is a bigint headed for a `::bigint` cast — reject anything non-numeric
  // here, so a hand-typed `?from=abc` is ignored rather than throwing a 500 in Postgres.
  const from = numeric(sp.from)
  const to = numeric(sp.to)
  const cursor = numeric(sp.cursor)
  const selectedTurnId = numeric(sp.turn)

  // An explicit `?tab=info` wins over a leftover selection; otherwise naming a turn IS asking for
  // the turns tab, so a shared `?turn=8412` link opens where that turn can be read.
  const tab: LifeTab = sp.tab === 'info'
    ? 'info'
    : sp.tab === 'turns' || selectedTurnId !== null ? 'turns' : 'info'
  const turnsTab = tab === 'turns'

  // Canonical params for link-building: malformed values dropped, so no control ever re-propagates
  // garbage. Paging is one-directional (always older from the newest); returning to a newer page is
  // the browser Back button, which keeps the keyset stable and sidesteps the ambiguity of a single
  // directional `hasMore`. The window survives a tab switch — zoom to a day, read the soul, come
  // back to the same day.
  const linkParams: Record<string, string | undefined> = {
    tab: turnsTab ? 'turns' : undefined,
    turn: turnsTab ? (selectedTurnId ?? undefined) : undefined,
    from: from ?? undefined,
    to: to ?? undefined,
    cursor: cursor ?? undefined,
  }

  // `config` is the same row the roster configures, read here so this Sim can be configured, started
  // and stopped from the page where its life is being read — the settings and the consequences of
  // those settings belong on one screen.
  const [header, config, boundaries, grid, memories, page, turn] = await Promise.all([
    getLifeHeader(db, userId, simId),
    getSim(db, userId, { playerId: sim.playerId, simId }),
    // Both tabs need the rewind boundaries: the minimap overlays them, the list breaks runs on them.
    getSegmentBoundaries(db, userId, simId),
    turnsTab ? getLifeGrid(db, userId, simId) : Promise.resolve([]),
    turnsTab ? Promise.resolve(NO_MEMORIES) : getMemories(db, userId, simId),
    turnsTab ? listTurns(db, userId, simId, { from, to, cursor, limit: 50 }) : Promise.resolve(NO_TURNS),
    // The one read permitted the heavy text columns, and only when a turn is actually open.
    turnsTab && selectedTurnId !== null
      ? getTurn(db, userId, simId, selectedTurnId)
      : Promise.resolve<TurnDetail | null>(null),
  ])
  if (header === null) notFound()

  // Witnessed autonomy: a second decision for the same event means the game acted on its own.
  const siblingId = turn === null ? null : await getSiblingDecisionId(db, turn.decision)

  // The minimap covers the active window if one is set, else the whole life.
  const range =
    from !== null && to !== null
      ? { minId: from, maxId: to }
      : header.minId !== null && header.maxId !== null
        ? { minId: header.minId, maxId: header.maxId }
        : null
  const buckets = !turnsTab && range !== null ? await getLifeMinimap(db, userId, simId, range) : []

  const windowed = from !== null || to !== null

  return (
    <div className="flex flex-col gap-5">
      <LifeBreadcrumbs
        trail={[
          // The household is a label, not a link: /sims lists every household, so there is no
          // separate page for one.
          { label: 'Sims', href: '/sims' },
          { label: header.householdName },
          { label: header.simName ?? 'Unnamed Sim' },
        ]}
      />

      {/* Identity stays ABOVE the tabs: whose life this is, and the controls for it, are true on
          both tabs and should not vanish when you go looking at turns. */}
      <LifeIdentity
        header={header}
        // `config` is null only if the Sim stopped being owned between the two reads above.
        actions={config === null ? undefined : <SimControls sim={simSettings(config)} />}
      />

      <LifeTabs
        householdId={householdId}
        simId={simId}
        params={linkParams}
        active={tab}
        turnCount={header.turns}
      />

      {turnsTab ? (
        <>
          {/* The day grid is the window filter, so it belongs to the tab it filters. */}
          <LifeGrid householdId={householdId} simId={simId} params={linkParams} days={grid} />

          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              The narrated chain — refusals collapsed, never hidden. Showing up to 50 turns of{' '}
              {header.turns} — ordering is turn id, never sim time.
            </p>
            {windowed && (
              <Link
                href={lifeQueryHref(householdId, simId, linkParams, { from: null, to: null, cursor: null, dir: null })}
                className="rounded-md border px-2.5 py-1 text-xs hover:bg-muted"
              >
                Zoomed to #{from ?? '…'}–#{to ?? '…'} · show whole life ✕
              </Link>
            )}
          </div>

          {/*
            ONE fixed-height row for the pair. Both columns are `h-full` and scroll internally, so
            neither the 50-row list nor a turn with a 200-line prompt can change the page's height.
            The height is viewport-derived rather than `h-full`, because nothing above it in the
            layout is height-constrained — the shell's `<main>` grows with its content — and the
            subtraction is what the chrome above this row costs (shell + breadcrumbs + identity +
            tabs + grid). Only from `lg`: on a narrow screen the two stack and the page scrolls,
            which is the right behaviour there.
          */}
          <div className="grid gap-4 lg:h-[calc(100svh-27rem)] lg:min-h-[32rem] lg:grid-cols-[26rem_minmax(0,1fr)]">
            {/* An explicit height at both breakpoints, so the list's `h-full` has something
                definite to resolve against and its inner scroll actually engages. */}
            <div className="flex h-[70svh] min-h-0 flex-col lg:h-full">
              <TurnList
                householdId={householdId}
                simId={simId}
                params={linkParams}
                rows={page.rows}
                hasMore={page.hasMore}
                boundaries={boundaries}
                selectedId={selectedTurnId}
              />
            </div>
            {/* Auto height when stacked on a narrow screen — a long prompt should flow with the
                page there, not scroll inside a phone-sized box. */}
            <div className="min-h-0">
              <TurnPane
                householdId={householdId}
                simId={simId}
                params={linkParams}
                requestedId={selectedTurnId}
                turn={turn}
                siblingId={siblingId}
              />
            </div>
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-5">
          <LifeStats header={header} />

          {range !== null && (
            <Minimap buckets={buckets} range={range} boundaries={boundaries} memories={memories} />
          )}

          <MemoryRail
            householdId={householdId}
            simId={simId}
            params={linkParams}
            memories={memories}
          />
        </div>
      )}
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
