/**
 * /sims — every Sim this account can see, and the controls that decide whether it is alive.
 *
 * A Server Component: the table is read straight from Postgres on each request. It is dynamic by
 * construction because `headers()` is a request-time API, which is what we want — a cached copy
 * of this page would show a Sim as running seconds after a human stopped it.
 */
import { headers } from 'next/headers'
import { eq } from 'drizzle-orm'

import { getSessionUser } from '../../../lib/better-auth'
import { listSims } from '../../../lib/control'
import { db } from '../../../../../packages/db/index'
import { simConfig } from '../../../../../packages/db/index'

import { SimList, type SimRow } from './sim-list'

export const metadata = { title: 'Sims · Sims4AI control plane' }

export default async function SimsPage() {
  const user = await controlUser()
  if (user === null) return <SignedOut />

  const sims = await listSims(db, user.userId)

  /**
   * `last_seen` is read separately because `SimConfig` deliberately does not carry it: that type
   * is the CONFIGURATION contract, consumed on the event path, and telemetry has no business in
   * it. This is a UI-only augmentation, so it lives here rather than widening lib/control.ts.
   *
   * It is also the single most useful column on this page. "Registered but last seen an hour ago"
   * and "registered and reporting every few seconds" look identical without it, and they mean
   * completely different things about whether the mod is actually connected.
   */
  const seen = await lastSeenByScope(user.userId)

  const rows: SimRow[] = sims.map((s) => ({
    playerId: s.playerId,
    simId: s.simId,
    simName: s.simName,
    householdName: s.householdName,
    status: s.status,
    provider: s.provider,
    model: s.model,
    // Stays a decimal string end to end — PORTING.md A1. Nothing on the way to the browser is
    // allowed to make this a number.
    budgetUsd: s.budgetUsd,
    maxLlmCallsPerHour: s.maxLlmCallsPerHour,
    minResponseIntervalS: s.minResponseIntervalS,
    // The soul, as the prompt layers will read it — see formatCharacterSheet / formatGoalsRoutine
    // in lib/prompts.ts. Null means the layer is omitted entirely, which is why the editor must
    // never turn a cleared field into ''.
    profile: s.profile,
    goals: s.goals,
    routine: s.routine,
    lastSeenIso: seen.get(key(s.playerId, s.simId)) ?? null,
  }))

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-medium">Sims</h1>
        <p className="text-sm text-muted-foreground">
          A Sim registers itself the first time the game sends an event for it, and stays inert
          until you pick a model and start it.
        </p>
      </div>
      <SimList sims={rows} />
    </div>
  )
}

/* ─── data ─────────────────────────────────────────────────────────────────── */

const key = (playerId: string, simId: string) => `${playerId}\u001F${simId}`

async function lastSeenByScope(userId: string | null): Promise<Map<string, string>> {
  const query = db
    .select({
      playerId: simConfig.playerId,
      simId: simConfig.simId,
      lastSeen: simConfig.lastSeen,
    })
    .from(simConfig)

  // Same scoping rule as `listSims`, for the same reason: a column joined onto a scoped list must
  // not be read from a wider set than the list itself.
  const rows = userId === null ? await query : await query.where(eq(simConfig.userId, userId))

  return new Map(rows.map((r) => [key(r.playerId, r.simId), r.lastSeen.toISOString()]))
}

/* ─── who is asking ────────────────────────────────────────────────────────── */

/**
 * DUPLICATED from the two control route handlers, which cannot export a shared helper (Next only
 * permits request-handler exports from `route.ts`). The policy is one call to `getSessionUser()`;
 * see app/api/control/sims/route.ts for why `{ userId: null }` is a legitimate caller on a
 * single-user local install and a 401 on anything with auth configured.
 */
async function controlUser(): Promise<{ userId: string | null } | null> {
  // `getSessionUser` takes a Request so it stays usable from route handlers and tests. A Server
  // Component has no Request object, so borrow this one's headers — which is also what marks this
  // page as dynamic.
  const req = new Request('http://control.local/sims', { headers: await headers() })
  const userId = await getSessionUser(req)
  if (userId !== null) return { userId }
  return null
}

function SignedOut() {
  return (
    <div className="rounded-xl border border-dashed p-8 text-center">
      <h1 className="font-heading text-base font-medium">Sign in to manage your Sims</h1>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
        This deployment has authentication configured, so Sims are scoped to an account. Sign in
        with the account whose API key the mod is using — the two must match, or you will be
        looking at an empty list while your Sims register under a different owner.
      </p>
      <a
        href="/sign-in?next=/sims"
        className="mt-4 inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
      >
        Sign in
      </a>
    </div>
  )
}
