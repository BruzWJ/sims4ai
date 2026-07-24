/**
 * /sims/[householdId]/[simId]/turn/[decisionId] — THE TURN PANEL as its own route.
 *
 * This is the ONLY page permitted the large text columns, and it reads them only through `getTurn`,
 * which structurally enforces the allowlist: the list route cannot import it. `getTurn` proves
 * ownership in SQL (user_id + sim_id) and returns null for an unowned or missing decision, so the
 * page cannot confirm a turn exists for someone else. Citeable on a cold load: "turn #8412" resolves
 * from a bare URL.
 */
import { sql } from 'drizzle-orm'
import { headers } from 'next/headers'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'

import { LifeBreadcrumbs } from '../../../../../../../components/life/breadcrumbs'
import { simClock } from '../../../../../../../components/life/format'
import { OutcomeBadge } from '../../../../../../../components/life/outcome'
import { lifeHref, turnHref } from '../../../../../../../components/life/routes'
import { TurnPanel } from '../../../../../../../components/life/turn-panel'
import { getSessionUser } from '../../../../../../../lib/better-auth'
import { getTurn, resolveSim } from '../../../../../../../lib/life'
import { db } from '../../../../../../../../../packages/db/index'

export const metadata = { title: 'Turn · Sims4AI control plane' }

export default async function TurnPage({
  params,
}: {
  params: Promise<{ householdId: string; simId: string; decisionId: string }>
}) {
  const { householdId, simId, decisionId } = await params
  // decision.id is a bigint; reject a non-numeric segment before it reaches a `::bigint` cast.
  if (!/^\d+$/.test(decisionId)) notFound()

  const userId = await getSessionUser(
    new Request('http://control.local/', { headers: await headers() }),
  )
  if (userId === null) notFound()

  const [turn, resolved] = await Promise.all([
    getTurn(db, userId, simId, decisionId),
    resolveSim(db, userId, simId),
  ])
  if (turn === null) notFound()

  // Canonicalise a stale household prefix the same way the life page does.
  const identity = resolved.find((r) => r.playerId === turn.decision.playerId) ?? resolved[0] ?? null
  const currentHousehold = identity?.householdId ?? householdId
  if (currentHousehold !== householdId) redirect(turnHref(currentHousehold, simId, decisionId))

  // Witnessed autonomy: a second decision for the same event means the game acted on its own. This
  // is a tiny id-only query — never a heavy column — and ownership is already proved by getTurn.
  let siblingId: string | null = null
  if (turn.decision.eventId !== null) {
    const sib = (await db.execute(sql`
      SELECT id::text AS id FROM decision
      WHERE player_id = ${turn.decision.playerId} AND sim_id = ${turn.decision.simId}
        AND event_id = ${turn.decision.eventId}::bigint AND id <> ${turn.decision.id}::bigint
      LIMIT 1`)) as unknown as { id: string }[]
    siblingId = sib[0]?.id ?? null
  }

  const simName = identity?.simName ?? 'Unnamed Sim'
  const householdName = identity?.householdName ?? householdId
  const clock = simClock(turn.decision.simDay, turn.decision.simHour)

  return (
    <div className="flex flex-col gap-6">
      <LifeBreadcrumbs
        trail={[
          { label: 'Sims', href: '/sims' },
          { label: householdName, href: `/sims/${encodeURIComponent(currentHousehold)}` },
          { label: simName, href: lifeHref(currentHousehold, simId) },
          { label: `turn #${turn.decision.id}` },
        ]}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div className="flex items-center gap-3">
          <h1 className="font-heading text-xl font-medium">
            Turn <span className="font-mono">#{turn.decision.id}</span>
          </h1>
          <OutcomeBadge outcome={turn.decision.outcome} />
          {clock !== null && <span className="text-xs text-muted-foreground">{clock}</span>}
        </div>
        <Link
          href={lifeHref(currentHousehold, simId)}
          className="rounded-md border px-2.5 py-1 text-xs hover:bg-muted"
        >
          ← back to the life
        </Link>
      </div>

      <TurnPanel householdId={currentHousehold} simId={simId} turn={turn} siblingId={siblingId} />
    </div>
  )
}
