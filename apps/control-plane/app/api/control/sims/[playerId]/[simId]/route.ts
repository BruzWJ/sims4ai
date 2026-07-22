/**
 * Configure and start/stop one Sim. This is what replaced the in-game `ai.start` / `ai.stop`
 * cheats, so it is the only thing standing between "a Sim appeared in a household" and "a Sim is
 * spending the operator's money".
 *
 *   PATCH { model?, budgetUsd?, provider?, maxLlmCallsPerHour?, minResponseIntervalS?,
 *           memoryFlushIntervalDays?, soulReflectionIntervalDays? }        configure
 *   POST  { action: 'start' | 'stop' }                                    run control
 *
 * Human path: better-auth session only. See the header of ../../route.ts for why `resolveTenant`
 * has no business here.
 */
import { z } from 'zod'

import { verifyOwnership } from '../../../../../../lib/auth'
import { getSessionUser } from '../../../../../../lib/better-auth'
import {
  configureSim,
  getSim,
  setSimStatus,
  type SimConfig,
  type SimConfigChanges,
  type SimScope,
} from '../../../../../../lib/control'
import { db } from '../../../../../../../../packages/db/index'

interface RouteContext {
  // Next 16: dynamic segments arrive as a Promise. Typed by hand rather than with the global
  // `RouteContext<'/...'>` helper because that type only exists after `next typegen` has run, and
  // `tsc --noEmit` on a clean checkout would not find it.
  params: Promise<{ playerId: string; simId: string }>
}

/**
 * Confirm this human may touch this Sim, and hand back its current row.
 *
 * `configureSim` and `setSimStatus` take a (player_id, sim_id) and NOTHING ELSE — they are the
 * storage layer and do not know about tenants. Without this gate any signed-in user could
 * configure, start and bill any other user's Sim just by naming its ids, which are not secret.
 *
 * Ownership is established only by the authenticated household roster sync. This route verifies
 * that binding without creating one, so a signed-in user cannot reserve an arbitrary player id by
 * visiting a guessed URL before the real game install synchronizes.
 *
 * Runs BEFORE the body is validated, deliberately: authorization should not depend on the shape
 * of a payload we may be about to reject.
 */
type Authorized = { ok: true; sim: SimConfig } | { ok: false; status: 403 | 404; error: string }

async function authorize(user: { userId: string }, scope: SimScope): Promise<Authorized> {
  const owned = await verifyOwnership(db, { userId: user.userId }, scope.playerId)
  if (!owned.ok) return { ok: false, status: 403, error: 'that Sim belongs to another account' }

  const sim = await getSim(db, user.userId, scope)
  if (sim === null) {
    return {
      ok: false,
      status: 404,
      error: 'no such Sim — load its household in the game so the roster can synchronize',
    }
  }
  return { ok: true, sim }
}

/* ─── request body ─────────────────────────────────────────────────────────── */

/**
 * `budgetUsd` is a STRING here and stays one all the way to `numeric(12,4)` — ARCHITECTURE.md §7.
 * A JSON number is a different contract and is rejected before money can pass through a float.
 */

/** Plain decimal only, within numeric(12,4). No exponents, signs, or whitespace. */
const DECIMAL = /^\d{1,8}(\.\d{1,4})?$/

const canonicalText = (max: number) => z.string().min(1).max(max).refine(
  (value) => value === value.trim(),
  'must not have surrounding whitespace',
)

const configureBody = z.strictObject({
  model: canonicalText(200).nullable().optional(),
  provider: canonicalText(100).nullable().optional(),
  maxLlmCallsPerHour: z.number().int().min(1).max(100_000).nullable().optional(),
  // 0 is not a valid pace — it means "no gate", which is what `null` says unambiguously.
  minResponseIntervalS: z.number().int().min(1).max(86_400).nullable().optional(),
  memoryFlushIntervalDays: z.number().int().min(1).max(10_000).optional(),
  soulReflectionIntervalDays: z.number().int().min(1).max(10_000).optional(),
  budgetUsd: z.string().regex(DECIMAL).nullable().optional(),
  // NO profile/goals/routine. The soul is the AGENT's, not the operator's: a human editing it
  // would be authoring the personality the experiment exists to observe. Humans can read it in
  // /sims; only the Sim may change it. Rejected here rather than ignored.
}).refine((body) => Object.keys(body).length > 0, 'at least one setting is required')

/**
 * Build the patch from the keys that were ACTUALLY PRESENT.
 *
 * This is the sharp edge of the whole route. `configureSim` decides what to write with
 * `'model' in fields`, and `in` is true for a key explicitly set to `undefined`. So the obvious
 * spread —
 *
 *     configureSim(db, userId, scope, { model: body.model, budgetUsd: body.budgetUsd })
 *
 * — turns a PATCH of `{ budgetUsd: '5' }` into `model = NULL`, because `body.model` is undefined,
 * the key exists, and `undefined ?? null` is null. That wipes the model off a Sim while leaving
 * its status alone: `status = CASE WHEN status = 'unconfigured' AND … END` does not demote a
 * `enabled` row, so the result is a Sim the UI shows as enabled that can never call a model
 * again. Assign only what was sent.
 */
function toFields(body: z.infer<typeof configureBody>): SimConfigChanges {
  const fields: SimConfigChanges = {}
  if (body.model !== undefined) fields.model = body.model
  if (body.provider !== undefined) fields.provider = body.provider
  if (body.maxLlmCallsPerHour !== undefined) fields.maxLlmCallsPerHour = body.maxLlmCallsPerHour
  if (body.minResponseIntervalS !== undefined) fields.minResponseIntervalS = body.minResponseIntervalS
  if (body.memoryFlushIntervalDays !== undefined) {
    fields.memoryFlushIntervalDays = body.memoryFlushIntervalDays
  }
  if (body.soulReflectionIntervalDays !== undefined) {
    fields.soulReflectionIntervalDays = body.soulReflectionIntervalDays
  }
  if (body.budgetUsd !== undefined) fields.budgetUsd = body.budgetUsd

  return fields
}

/* ─── handlers ─────────────────────────────────────────────────────────────── */

export async function PATCH(req: Request, ctx: RouteContext) {
  return handle(req, ctx, 'configure')
}

export async function POST(req: Request, ctx: RouteContext) {
  return handle(req, ctx, 'run-control')
}

const actionBody = z.strictObject({ action: z.enum(['start', 'stop']) })

async function handle(req: Request, ctx: RouteContext, kind: 'configure' | 'run-control') {
  const userId = await getSessionUser(req)
  if (userId === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  const { playerId, simId } = await ctx.params
  const scope: SimScope = { playerId, simId }

  const raw: unknown = await req.json().catch(() => null)
  if (raw === null || typeof raw !== 'object') {
    return Response.json({ error: 'expected a JSON object body' }, { status: 400 })
  }

  const auth = await authorize({ userId }, scope)
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })

  if (kind === 'run-control') {
    const parsed = actionBody.safeParse(raw)
    if (!parsed.success) {
      return Response.json({ error: "action must be 'start' or 'stop'" }, { status: 400 })
    }
    return runControl(scope, parsed.data.action, userId)
  }

  return configure(scope, auth.sim, raw)
}

async function configure(scope: SimScope, current: SimConfig, raw: unknown) {
  const parsed = configureBody.safeParse(raw)
  if (!parsed.success) {
    return Response.json(
      { error: 'invalid settings', detail: z.treeifyError(parsed.error) },
      { status: 400 },
    )
  }

  const fields = toFields(parsed.data)

  // Clearing the model of an enabled Sim would leave it enabled with nothing to call.
  // `configureSim` promotes unconfigured → paused but never demotes, so it cannot catch this
  // itself. Refuse loudly instead of creating a row whose status lies (ARCHITECTURE.md §9).
  if (fields.model === null && current.status === 'enabled') {
    return Response.json(
      { error: 'stop the Sim before removing its model' },
      { status: 409 },
    )
  }

  const updated = await configureSim(db, current.userId, scope, fields)
  return Response.json({ sim: updated })
}

async function runControl(scope: SimScope, action: 'start' | 'stop', userId: string) {
  const updated = await setSimStatus(
    db, userId, scope, action === 'start' ? 'enabled' : 'paused',
  )

  // `setSimStatus` refuses to start a Sim with no model in its WHERE clause and reports that as
  // null. Existence was already established by `authorize`, so on the start path null can only
  // mean "no model". Surfacing it as an error is the whole point of that refusal — a Sim that
  // looks started and then silently declines every event is worse than a visible failure. The UI
  // disables the button for this case too, but the API cannot rely on the UI to be the gate.
  if (updated === null) {
    return action === 'start'
      ? Response.json({ error: 'pick a model before starting this Sim' }, { status: 409 })
      : Response.json({ error: 'no such Sim' }, { status: 404 })
  }
  return Response.json({ sim: updated })
}
