/**
 * Configure and start/stop one Sim. This is what replaced the in-game `ai.start` / `ai.stop`
 * cheats, so it is the only thing standing between "a Sim appeared in a household" and "a Sim is
 * spending the operator's money".
 *
 *   PATCH { model?, budgetUsd?, provider?, maxLlmCallsPerHour?, minResponseIntervalS?,
 *           profile?, goals?, routine? }                                  configure
 *   POST  { ...same }                                                     configure
 *   POST  { action: 'start' | 'stop' }                                    run control
 *
 * Human path: better-auth session only. See the header of ../../route.ts for why `resolveTenant`
 * has no business here.
 */
import { z } from 'zod'

import { claimOwnership } from '../../../../../../lib/auth'
import { getSessionUser } from '../../../../../../lib/better-auth'
import {
  configureSim,
  listSims,
  setSimStatus,
  type SimConfig,
  type SimScope,
} from '../../../../../../lib/control'
import { db } from '../../../../../../../../packages/db/index'

interface RouteContext {
  // Next 16: dynamic segments arrive as a Promise. Typed by hand rather than with the global
  // `RouteContext<'/...'>` helper because that type only exists after `next typegen` has run, and
  // `tsc --noEmit` on a clean checkout would not find it.
  params: Promise<{ playerId: string; simId: string }>
}

/* ─── who is asking ────────────────────────────────────────────────────────── */

/**
 * DUPLICATED from app/api/control/sims/route.ts (and app/(control)/sims/page.tsx) because a
 * `route.ts` may not export anything but request handlers. The policy itself is a single call to
 * `getSessionUser()`; only the plumbing is copied. There is no anonymous caller: every Sim is
 * scoped to an account, so no session means 401.
 */
async function controlUser(req: Request): Promise<{ userId: string } | null> {
  const userId = await getSessionUser(req)
  return userId === null ? null : { userId }
}

/**
 * Confirm this human may touch this Sim, and hand back its current row.
 *
 * `configureSim` and `setSimStatus` take a (player_id, sim_id) and NOTHING ELSE — they are the
 * storage layer and do not know about tenants. Without this gate any signed-in user could
 * configure, start and bill any other user's Sim just by naming its ids, which are not secret.
 *
 * `claimOwnership` first, because it is the same first-come rule the mod's path applies: it
 * adopts a row whose `user_id` is still NULL (a Sim the mod registered before auth was
 * configured) and refuses one that belongs to somebody else. It returns ok for a row that does
 * not exist at all, so existence is established separately below — a Sim the game has never sent
 * an event for is a 404 here, not an invitation to conjure one. That keeps the UI honest about
 * the actual flow: the mod registers Sims, the human configures them.
 *
 * Runs BEFORE the body is validated, deliberately: authorization should not depend on the shape
 * of a payload we may be about to reject. That is safe because the only write `claimOwnership`
 * performs is the idempotent adoption of a row this caller is already entitled to adopt.
 */
type Authorized = { ok: true; sim: SimConfig } | { ok: false; status: 403 | 404; error: string }

async function authorize(user: { userId: string }, scope: SimScope): Promise<Authorized> {
  const claim = await claimOwnership(db, { userId: user.userId }, scope.playerId, scope.simId)
  if (!claim.ok) return { ok: false, status: 403, error: 'that Sim belongs to another account' }

  // Re-read through `listSims` rather than querying `sim.config` directly, so the scoping rule
  // that decides what this user may SEE is the same one that decides what they may CHANGE.
  const sim = (await listSims(db, user.userId)).find(
    (s) => s.playerId === scope.playerId && s.simId === scope.simId,
  )
  if (sim === undefined) {
    return {
      ok: false,
      status: 404,
      error: 'no such Sim — it registers itself the first time the game sends an event for it',
    }
  }
  return { ok: true, sim }
}

/* ─── request body ─────────────────────────────────────────────────────────── */

/**
 * `budgetUsd` is a STRING here and stays one all the way to `numeric(12,4)` — PORTING.md A1.
 * `z.number()` would have been the natural choice and is precisely the bug: it drags money
 * through a float, and the error compounds across thousands of calls. A client that sends a JSON
 * number is still accepted (A1 also says be tolerant on input), but it is converted with
 * `String()` and never with arithmetic.
 */
/**
 * The three SOUL fields are bounded because every one of them is pasted into the system prompt on
 * every single turn — an unbounded profile is not a storage problem, it is a bill.
 */
const SOUL_MAX = 8_000

const configureBody = z.strictObject({
  model: z.string().max(200).nullable().optional(),
  provider: z.string().max(100).nullable().optional(),
  maxLlmCallsPerHour: z.number().int().min(1).max(100_000).nullable().optional(),
  // 0 is not a valid pace — it means "no gate", which is what `null` says unambiguously.
  minResponseIntervalS: z.number().int().min(1).max(86_400).nullable().optional(),
  budgetUsd: z.union([z.string(), z.number()]).nullable().optional(),
  profile: z.string().max(SOUL_MAX).nullable().optional(),
  goals: z.string().max(SOUL_MAX).nullable().optional(),
  routine: z.string().max(SOUL_MAX).nullable().optional(),
})

/** Plain decimal only, within numeric(12,4). No exponents, no signs, no `Infinity`. */
const DECIMAL = /^\d{1,8}(\.\d{1,4})?$/
const INVALID = Symbol('invalid budget')

function normalizeBudget(value: string | number | null): string | null | typeof INVALID {
  if (value === null) return null
  // String(5.5) === '5.5' — no arithmetic, so nothing is rounded that was not already rounded by
  // the client's own JSON encoder. `1e21` stringifies to '1e+21' and is rejected below rather
  // than being silently stored as something Postgres reads differently.
  const text = (typeof value === 'number' ? String(value) : value).trim()
  if (text === '') return null
  return DECIMAL.test(text) ? text : INVALID
}

/**
 * Build the patch from the keys that were ACTUALLY PRESENT.
 *
 * This is the sharp edge of the whole route. `configureSim` decides what to write with
 * `'model' in fields`, and `in` is true for a key explicitly set to `undefined`. So the obvious
 * spread —
 *
 *     configureSim(db, scope, { model: body.model, budgetUsd: body.budgetUsd })
 *
 * — turns a PATCH of `{ budgetUsd: '5' }` into `model = NULL`, because `body.model` is undefined,
 * the key exists, and `undefined ?? null` is null. That wipes the model off a Sim while leaving
 * its status alone: `status = CASE WHEN status = 'unconfigured' AND … END` does not demote a
 * `running` row, so the result is a Sim the UI shows as running that can never call a model
 * again. Assign only what was sent.
 */
function toFields(body: z.infer<typeof configureBody>, budget: string | null): Partial<SimConfig> {
  const fields: Partial<SimConfig> = {}
  if (body.model !== undefined) fields.model = body.model === null ? null : body.model.trim() || null
  if (body.provider !== undefined) {
    fields.provider = body.provider === null ? null : body.provider.trim() || null
  }
  if (body.maxLlmCallsPerHour !== undefined) fields.maxLlmCallsPerHour = body.maxLlmCallsPerHour
  if (body.minResponseIntervalS !== undefined) fields.minResponseIntervalS = body.minResponseIntervalS
  if (body.budgetUsd !== undefined) fields.budgetUsd = budget

  /**
   * Blank collapses to NULL, and that distinction is load-bearing. lib/prompts.ts emits each of
   * these layers only when its text is non-empty, so a stored `''` and a stored NULL read the same
   * to the model — but `''` is a value the UI would show back as "set", leaving the human editing a
   * field they believe is doing something. One representation for absent.
   */
  for (const key of ['profile', 'goals', 'routine'] as const) {
    const value = body[key]
    if (value !== undefined) fields[key] = value === null ? null : value.trim() || null
  }
  return fields
}

/* ─── handlers ─────────────────────────────────────────────────────────────── */

export async function PATCH(req: Request, ctx: RouteContext) {
  return handle(req, ctx, 'configure-only')
}

export async function POST(req: Request, ctx: RouteContext) {
  return handle(req, ctx, 'configure-or-act')
}

const actionBody = z.strictObject({ action: z.enum(['start', 'stop']) })

async function handle(req: Request, ctx: RouteContext, kind: 'configure-only' | 'configure-or-act') {
  const user = await controlUser(req)
  if (user === null) return Response.json({ error: 'not signed in' }, { status: 401 })

  const { playerId, simId } = await ctx.params
  const scope: SimScope = { playerId, simId }

  const raw: unknown = await req.json().catch(() => null)
  if (raw === null || typeof raw !== 'object') {
    return Response.json({ error: 'expected a JSON object body' }, { status: 400 })
  }

  const auth = await authorize(user, scope)
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })

  if (kind === 'configure-or-act' && 'action' in raw) {
    const parsed = actionBody.safeParse(raw)
    if (!parsed.success) {
      return Response.json({ error: "action must be 'start' or 'stop'" }, { status: 400 })
    }
    return runControl(scope, parsed.data.action)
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

  const budget = normalizeBudget(parsed.data.budgetUsd ?? null)
  if (budget === INVALID) {
    return Response.json(
      { error: 'budgetUsd must be a plain decimal like "5" or "12.5000" (max 4 decimal places)' },
      { status: 400 },
    )
  }

  const fields = toFields(parsed.data, budget)

  // Clearing the model of a RUNNING Sim would leave it running with nothing to call.
  // `configureSim` promotes unconfigured → ready but never demotes, so it cannot catch this
  // itself. Refuse loudly instead of creating a row whose status lies (PORTING.md F2).
  if (fields.model === null && current.status === 'running') {
    return Response.json(
      { error: 'stop the Sim before removing its model' },
      { status: 409 },
    )
  }

  const updated = await configureSim(db, scope, fields)
  return Response.json({ sim: updated })
}

async function runControl(scope: SimScope, action: 'start' | 'stop') {
  const updated = await setSimStatus(db, scope, action === 'start' ? 'running' : 'stopped')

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
