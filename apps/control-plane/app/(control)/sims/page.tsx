/**
 * /sims — every Sim this account can see, and the controls that decide whether it is alive.
 *
 * A Server Component: the table is read straight from Postgres on each request. It is dynamic by
 * construction because `headers()` is a request-time API, which is what we want — a cached copy
 * of this page would show a Sim as running seconds after a human stopped it.
 */
import { headers } from 'next/headers'
import { eq, sql } from 'drizzle-orm'

import { getSessionUser } from '../../../lib/better-auth'
import { listSims } from '../../../lib/control'
import { db } from '../../../../../packages/db/index'
import { simConfig } from '../../../../../packages/db/index'

import { SimList, type SimRow } from './sim-list'

export const metadata = { title: 'Sims · Sims4AI control plane' }

export default async function SimsPage() {
  const req = new Request('http://control.local/sims', { headers: await headers() })
  const userId = await getSessionUser(req)
  if (userId === null) return <SignedOut />

  const sims = await listSims(db, userId)

  /**
   * `last_seen` is read separately because `SimConfig` deliberately does not carry it: that type
   * is the CONFIGURATION contract, consumed on the event path, and telemetry has no business in
   * it. This is a UI-only augmentation, so it lives here rather than widening lib/control.ts.
   *
   * It is also the single most useful column on this page. "Registered but last seen an hour ago"
   * and "registered and reporting every few seconds" look identical without it, and they mean
   * completely different things about whether the mod is actually connected.
   */
  const seen = await lastSeenByScope(userId)
  const health = await modHealthByScope(userId)

  const rows: SimRow[] = sims.map((s) => ({
    playerId: s.playerId,
    simId: s.simId,
    simName: s.simName,
    householdId: s.householdId,
    householdName: s.householdName,
    status: s.status,
    provider: s.provider,
    model: s.model,
    // Stays a decimal string end to end — ARCHITECTURE.md §7. Nothing on the way to the browser is
    // allowed to make this a number.
    budgetUsd: s.budgetUsd,
    maxLlmCallsPerHour: s.maxLlmCallsPerHour,
    minResponseIntervalS: s.minResponseIntervalS,
    memoryFlushIntervalDays: s.memoryFlushIntervalDays,
    soulReflectionIntervalDays: s.soulReflectionIntervalDays,
    // Read-only in the UI: the Sim wrote it. The Sim's life goal is the game's aspiration, shown
    // in the character sheet on the game side, not stored here.
    soul: s.soul,
    lastSeenIso: seen.get(key(s.playerId, s.simId)) ?? null,
    modHealth: health.get(key(s.playerId, s.simId)) ?? null,
  }))

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-medium">Sims</h1>
        <p className="text-sm text-muted-foreground">
          Loading a household synchronizes its full roster. Every Sim stays inert until you pick
          a model and start it.
        </p>
      </div>
      <SimList sims={rows} />
    </div>
  )
}

/* ─── data ─────────────────────────────────────────────────────────────────── */

const key = (playerId: string, simId: string) => `${playerId}\u001F${simId}`

async function lastSeenByScope(userId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({
      playerId: simConfig.playerId,
      simId: simConfig.simId,
      lastSeen: simConfig.lastSeen,
    })
    .from(simConfig)
    .where(eq(simConfig.userId, userId))

  return new Map(rows.map((r) => [key(r.playerId, r.simId), r.lastSeen.toISOString()]))
}

interface ModHealthView {
  healthy: boolean
  updatedAtIso: string
  detail: string | null
}

async function modHealthByScope(userId: string): Promise<Map<string, ModHealthView>> {
  const rows = await db.execute(sql`
        SELECT h.player_id, h.sim_id, h.healthy, h.snapshot, h.updated_at
        FROM sim.mod_health h
        JOIN sim.config c USING (player_id, sim_id)
        WHERE c.user_id = ${userId}`) as unknown as {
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
