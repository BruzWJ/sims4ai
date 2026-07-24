/**
 * /sims/[householdId] — one household, the browsable unit that mirrors the game's own structure.
 *
 * A Server Component read straight from Postgres. Ownership is proved in SQL: `getHousehold` scopes
 * by `user_id`, so an account that owns no Sim in this household gets `null` and a `notFound()` —
 * the page never confirms whether the household exists for anyone else.
 */
import { headers } from 'next/headers'
import Link from 'next/link'
import { notFound } from 'next/navigation'

import { LifeBreadcrumbs } from '../../../../components/life/breadcrumbs'
import { TimeAgo, costLabel } from '../../../../components/life/format'
import { lifeHref } from '../../../../components/life/routes'
import { SimStatusBadge } from '../../../../components/life/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '../../../../components/ui/card'
import { getSessionUser } from '../../../../lib/better-auth'
import { getHousehold } from '../../../../lib/life'
import { db } from '../../../../../../packages/db/index'

export const metadata = { title: 'Household · Sims4AI control plane' }

export default async function HouseholdPage({
  params,
}: {
  params: Promise<{ householdId: string }>
}) {
  const { householdId } = await params
  const userId = await getSessionUser(
    new Request('http://control.local/', { headers: await headers() }),
  )
  // The (control) layout already gates auth; this is a defensive backstop, never a reachable path.
  if (userId === null) notFound()

  const household = await getHousehold(db, userId, householdId)
  if (household === null) notFound()

  return (
    <div className="flex flex-col gap-6">
      <LifeBreadcrumbs
        trail={[{ label: 'Sims', href: '/sims' }, { label: household.householdName }]}
      />

      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-medium">{household.householdName}</h1>
        <p className="text-sm text-muted-foreground">
          {household.sims.length} {household.sims.length === 1 ? 'Sim' : 'Sims'} in this household.
          Open one to read its life.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {household.sims.map((s) => (
          <Link
            key={`${s.playerId} ${s.simId}`}
            href={lifeHref(household.householdId, s.simId)}
            prefetch={false}
            className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Card className="h-full transition-all hover:ring-2 hover:ring-primary/40">
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">{s.simName ?? 'Unnamed Sim'}</span>
                  <SimStatusBadge status={s.status} />
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 text-xs">
                <Field label="Model">
                  {s.model === null ? (
                    <span className="text-muted-foreground">not chosen</span>
                  ) : (
                    <span className="font-mono text-foreground">{s.model}</span>
                  )}
                </Field>
                <Field label="Lifetime cost">
                  {/* Exact string end to end — never routed through Number (ARCHITECTURE.md §7). */}
                  <span className="font-mono text-foreground">{costLabel(s.lifetimeCostUsd)}</span>
                </Field>
                <Field label="Last activity">
                  <TimeAgo iso={s.lastActivityIso} className="text-foreground" />
                </Field>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </div>
  )
}
