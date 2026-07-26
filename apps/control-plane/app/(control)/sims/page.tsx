/**
 * /sims — every household this account can see, every Sim in it, and the controls that decide
 * whether that Sim is alive.
 *
 * ONE page for the roster. There used to be a second (/sims/[householdId]) showing a single
 * household's cards, reachable from a heading link on a flat table here — two designs over the same
 * rows, where the table showed configuration and the cards showed spend, and neither showed both.
 * The cards won: they are the shape the game itself has (a household of Sims), and the per-Sim
 * configuration now opens in place, so nothing needs a page of its own to be edited.
 *
 * A Server Component: read straight from Postgres on each request, and dynamic by construction
 * because `headers()` is a request-time API — which is what we want, since a cached copy of this
 * page would show a Sim as running seconds after a human stopped it. `<AutoRefresh/>` is the only
 * client island that is not a control: roster sync happens on zone load, so the page has to keep
 * looking for Sims that were not there when it rendered.
 */
import { headers } from 'next/headers'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { sql } from 'drizzle-orm'

import { TimeAgo, costLabel } from '../../../components/life/format'
import { lifeHref } from '../../../components/life/routes'
import { SimStatusBadge } from '../../../components/life/status-badge'
import { AutoRefresh } from '../../../components/sims/auto-refresh'
import { groupHouseholds } from '../../../components/sims/households'
import { simSettings } from '../../../components/sims/settings'
import { SimControls } from '../../../components/sims/sim-controls'
import { Badge } from '../../../components/ui/badge'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../../../components/ui/card'
import { getSessionUser } from '../../../lib/better-auth'
import { listSims, type SimConfig } from '../../../lib/control'
import { listSimSummaries, type SimLifeSummary } from '../../../lib/life'
import { db } from '../../../../../packages/db/index'

export const metadata = { title: 'Sims · Sims4AI control plane' }

export default async function SimsPage() {
  const userId = await getSessionUser(
    new Request('http://control.local/sims', { headers: await headers() }),
  )
  // The (control) layout already redirects when signed out; this is a defensive backstop.
  if (userId === null) notFound()

  // The roster is `listSims` — the CONFIGURATION contract, which every Sim has from the moment the
  // mod registers it. Life facts (spend, activity) and mod health are separate reads because
  // `SimConfig` is consumed on the event path and telemetry has no business in it.
  const [sims, summaries, health] = await Promise.all([
    listSims(db, userId),
    listSimSummaries(db, userId),
    modHealthByScope(userId),
  ])

  const summaryByScope = new Map(summaries.map((s) => [key(s.playerId, s.simId), s]))
  const households = groupHouseholds(sims)

  return (
    <div className="flex flex-col gap-8">
      <AutoRefresh />

      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-medium">Sims</h1>
        <p className="text-sm text-muted-foreground">
          Loading a household in the game synchronizes its full roster. Every Sim stays inert until
          you pick a model and start it — open one to read the life it has lived so far.
        </p>
      </div>

      {households.length === 0 ? (
        <EmptyState />
      ) : (
        households.map((household) => (
          <section key={household.key} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-1">
              <h2 className="font-heading text-base font-medium">{household.name}</h2>
              <span className="text-xs text-muted-foreground">
                {household.rows.length} {household.rows.length === 1 ? 'Sim' : 'Sims'}
                <span className="px-1.5">·</span>
                <span className="font-mono">{household.householdId}</span>
              </span>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {household.rows.map((sim) => (
                <SimCard
                  key={key(sim.playerId, sim.simId)}
                  sim={sim}
                  summary={summaryByScope.get(key(sim.playerId, sim.simId)) ?? null}
                  health={health.get(key(sim.playerId, sim.simId)) ?? null}
                />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  )
}

/* ─── one Sim ──────────────────────────────────────────────────────────────── */

function SimCard({
  sim,
  summary,
  health,
}: {
  sim: SimConfig
  summary: SimLifeSummary | null
  health: ModHealthView | null
}) {
  return (
    <Card className="h-full">
      <CardHeader className="px-0">
        {/* The HEADER ROW is the link into the life, not the whole card — the card also holds
            buttons, and an anchor wrapped around those would nest interactive controls and swallow
            their clicks. The row spans the full width so the target is a band, not a word. */}
        <CardTitle>
          <Link
            href={lifeHref(sim.householdId, sim.simId)}
            // Don't prefetch: the life page runs the heavy timeline queries, and a roster of Sims
            // should not fire one per link on hover or on entering the viewport.
            prefetch={false}
            className="flex items-center justify-between gap-2 px-(--card-spacing) py-1 outline-none hover:bg-muted/50 hover:text-primary focus-visible:bg-muted/50"
          >
            <span className="min-w-0 truncate">{sim.simName ?? 'Unnamed Sim'}</span>
            <SimStatusBadge status={sim.status} />
          </Link>
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-2 text-xs">
        <Field label="Model">
          {sim.model === null ? (
            <span className="text-muted-foreground">not chosen</span>
          ) : (
            <span className="min-w-0 truncate font-mono text-foreground">{sim.model}</span>
          )}
        </Field>
        <Field label="Budget">
          {/* Exact string end to end — never routed through Number (ARCHITECTURE.md §7). */}
          {sim.budgetUsd === null ? (
            <span className="text-muted-foreground">unlimited</span>
          ) : (
            <span className="font-mono text-foreground">${sim.budgetUsd}</span>
          )}
        </Field>
        <Field label="Lifetime cost">
          <span className="font-mono text-foreground">
            {costLabel(summary?.lifetimeCostUsd ?? null)}
          </span>
        </Field>
        <Field label="Last activity">
          <TimeAgo iso={summary?.lastActivityIso ?? null} className="text-foreground" />
        </Field>
        <Field label="Mod health">
          <ModHealthBadge health={health} />
        </Field>
      </CardContent>

      <CardFooter className="justify-end">
        <SimControls sim={simSettings(sim)} />
      </CardFooter>
    </Card>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      {children}
    </div>
  )
}

/* ─── mod health ───────────────────────────────────────────────────────────── */

interface ModHealthView {
  healthy: boolean
  updatedAtIso: string
  detail: string | null
}

function ModHealthBadge({ health }: { health: ModHealthView | null }) {
  if (health === null) return <span className="text-muted-foreground">not reported</span>
  return (
    <Badge
      variant={health.healthy ? 'outline' : 'destructive'}
      title={
        health.healthy
          ? `All required hooks healthy · ${health.updatedAtIso}`
          : `${health.detail ?? 'A required in-game hook is unhealthy'} · ${health.updatedAtIso}`
      }
    >
      {health.healthy ? 'healthy' : 'unhealthy'}
    </Badge>
  )
}

/* ─── data ─────────────────────────────────────────────────────────────────── */

const key = (playerId: string, simId: string) => `${playerId}\u001F${simId}`

async function modHealthByScope(userId: string): Promise<Map<string, ModHealthView>> {
  const rows = await db.execute(sql`
    SELECT h.player_id, h.sim_id, h.healthy, h.snapshot, h.updated_at
    FROM mod_health AS h
    JOIN sim AS s USING (player_id, sim_id)
    WHERE s.user_id = ${userId}`) as unknown as {
          player_id: string
          sim_id: string
          healthy: boolean
          snapshot: Record<string, unknown>
          updated_at: Date | string
        }[]
  return new Map(rows.map((row) => [
    key(row.player_id, row.sim_id),
    {
      healthy: row.healthy,
      updatedAtIso: row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
      detail: healthDetail(row.snapshot),
    },
  ]))
}

function healthDetail(snapshot: Record<string, unknown>): string | null {
  const errors = Array.isArray(snapshot['errors']) ? snapshot['errors'] : []
  const first = errors[0]
  if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
    const message = (first as Record<string, unknown>)['message']
    if (typeof message === 'string') return message
  }
  return null
}

function EmptyState() {
  return (
    <div className="rounded-xl border border-dashed p-10 text-center">
      <h2 className="font-heading text-base font-medium">No Sims yet</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
        Start The Sims 4 with the mod installed and load a household. The roster sync will add
        every household member here.
      </p>
      <p className="mx-auto mt-3 max-w-md text-xs text-muted-foreground">
        This page refreshes on its own, so they will appear here as they arrive.
      </p>
    </div>
  )
}
