/**
 * Configure and start/stop one session-owned Sim.
 *
 *   PATCH { model?, budgetUsd?, provider?, maxLlmCallsPerHour?, minResponseIntervalSimMin?,
 *           memoryFlushIntervalDays?, soulReflectionIntervalDays? }        configure
 *   POST  { action: 'start' | 'stop' }                                    run control
 */
import { z } from 'zod'

import { getSessionUser } from '../../../../../../lib/better-auth'
import { fail, notSignedIn } from '../../../../../../lib/control-api'
import {
  configureSim,
  getSim,
  setSimStatus,
  type SimConfigChanges,
  type SimScope,
} from '../../../../../../lib/control'
import { wirePlayerIdSchema, wireSimIdSchema } from '../../../../../../lib/wire'
import { db } from '../../../../../../../../packages/db/index'

interface RouteContext {
  // Next 16: dynamic segments arrive as a Promise. Typed by hand rather than with the global
  // `RouteContext<'/...'>` helper because that type only exists after `next typegen` has run, and
  // `tsc --noEmit` on a clean checkout would not find it.
  params: Promise<{ playerId: string; simId: string }>
}

/* ─── request body ─────────────────────────────────────────────────────────── */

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
  // Sim-minutes between responses to raw events (~1.5 real seconds each at normal speed);
  // one sim-week is 10,080.
  minResponseIntervalSimMin: z.number().int().min(1).max(10_080).nullable().optional(),
  memoryFlushIntervalDays: z.number().int().min(1).max(10_000).optional(),
  soulReflectionIntervalDays: z.number().int().min(1).max(10_000).optional(),
  budgetUsd: z.string().regex(DECIMAL).nullable().optional(),
}).refine((body) => Object.keys(body).length > 0, 'at least one setting is required')

/**
 * Preserve PATCH presence semantics: an omitted key is not the same operation as an explicit null.
 */
function toFields(body: z.infer<typeof configureBody>): SimConfigChanges {
  const fields: SimConfigChanges = {}
  if (body.model !== undefined) fields.model = body.model
  if (body.provider !== undefined) fields.provider = body.provider
  if (body.maxLlmCallsPerHour !== undefined) fields.maxLlmCallsPerHour = body.maxLlmCallsPerHour
  if (body.minResponseIntervalSimMin !== undefined) fields.minResponseIntervalSimMin = body.minResponseIntervalSimMin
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
const routeScope = z.strictObject({
  playerId: wirePlayerIdSchema,
  simId: wireSimIdSchema,
})

async function handle(req: Request, ctx: RouteContext, kind: 'configure' | 'run-control') {
  const userId = await getSessionUser(req)
  if (userId === null) return notSignedIn()

  const parsedScope = routeScope.safeParse(await ctx.params)
  if (!parsedScope.success) {
    return fail(400, 'INVALID_REQUEST', 'Invalid Sim identity.')
  }
  const scope: SimScope = parsedScope.data

  const raw: unknown = await req.json().catch(() => null)
  if (raw === null || typeof raw !== 'object') {
    return fail(400, 'INVALID_REQUEST', 'Expected a JSON object body.')
  }

  // The lookup and both mutation functions include user_id in their storage predicates. One
  // session-scoped owner contract is enough; a parallel player-ownership gate could disagree.
  if (await getSim(db, userId, scope) === null) {
    return fail(
      404, 'NO_SUCH_SIM',
      'No such Sim — load its household in the game so the roster can synchronize.',
    )
  }

  if (kind === 'run-control') {
    const parsed = actionBody.safeParse(raw)
    if (!parsed.success) {
      return fail(400, 'INVALID_REQUEST', "Action must be 'start' or 'stop'.")
    }
    return runControl(scope, parsed.data.action, userId)
  }

  return configure(scope, userId, raw)
}

async function configure(scope: SimScope, userId: string, raw: unknown) {
  const parsed = configureBody.safeParse(raw)
  if (!parsed.success) {
    return fail(400, 'INVALID_SETTINGS', 'Invalid settings.', {
      detail: z.treeifyError(parsed.error),
    })
  }

  const fields = toFields(parsed.data)

  const updated = await configureSim(db, userId, scope, fields)
  if (updated === null) {
    return fail(409, 'SIM_RUNNING', 'Stop the Sim before removing its model.')
  }
  return Response.json({ sim: updated })
}

async function runControl(scope: SimScope, action: 'start' | 'stop', userId: string) {
  const updated = await setSimStatus(
    db, userId, scope, action === 'start' ? 'enabled' : 'paused',
  )

  // Existence was checked above, so a rejected start means the Sim has no model.
  if (updated === null) {
    return action === 'start'
      ? fail(409, 'MODEL_REQUIRED', 'Pick a model before starting this Sim.')
      : fail(404, 'NO_SUCH_SIM', 'No such Sim.')
  }
  return Response.json({ sim: updated })
}
