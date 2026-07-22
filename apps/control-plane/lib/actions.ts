/**
 * The dynamic action space, and the safety gate that guards it.
 *
 * There is no fixed action vocabulary. Each event, the in-game mod enumerates what the Sim can
 * do RIGHT NOW and ships it as `available_actions`. We filter for safety, rank to a
 * token-bounded menu, and expose a single `act(action_id)` tool whose enum IS that menu.
 *
 * SAFETY — read docs/ARCHITECTURE.md §3/§9 before touching this. Enumeration surfaces *everything* the
 * game affords, including death, debug, cheat and mod-admin interactions, so this denylist is
 * the canonical gate. Two layers, and the second is not optional:
 *   1. `isBlocked`    — withhold from the menu.
 *   2. `safeActCalls` — accept at most one offered id.
 * Shaping the menu alone is insufficient: models name ids they were never offered.
 */
import { z } from 'zod'

/** Exact health contract shipped beside every native action-menu snapshot. */
export const availableActionsHealthSchema = z.object({
  status: z.enum(['ready', 'partial', 'unavailable']),
  reasons: z.array(z.string()),
}).strict()
export type AvailableActionsHealth = z.infer<typeof availableActionsHealthSchema>

export const availableActionSchema = z.object({
  /** Stable within this menu snapshot; the AI picks by id. */
  id: z.string().min(1),
  /** Human-readable game display name, e.g. "Make Espresso". */
  label: z.string(),
  /** Object or Sim the action is on. */
  target: z.string(),
  /** Interaction category, used for grouping and safety. */
  category: z.string(),
  /** Needs it serves, lowercase (hunger/energy/social/…) — drives scoring. */
  commodities: z.array(z.string()),
  social: z.boolean(),
}).strict()
export type AvailableAction = z.infer<typeof availableActionSchema>

/**
 * Ambiguous English stems — word-boundary matched so "Skill" is not caught by "kill", nor
 * "studies" by "die".
 */
const BLOCKED_LABEL_RE =
  /\b(die|death|kill|murder|reset\s*(sim|object)?|delete|motherlode|rosebud|kaching|cheat|debug|set\s*money|money\s*cheat|age\s*up|set\s*age|make\s*(a\s*)?ghost|resurrect|possess|add\s*to\s*(active\s*)?family)\b/i

/**
 * Brand / concatenated stems — substring matched against an alphanumeric-compacted form, so
 * "WickedWhims", "MCCommandCenter", "TestingCheatsTrue" are caught even as single tokens.
 */
const BLOCKED_BRAND_STEMS = [
  'wicked', 'mccc', 'mccommand', 'mastercontroller', 'nisa', 'sacrificial',
  'testingcheats', 'cheatcode', 'basemental',
] as const

/** Categories are a controlled vocabulary, so substring matching is safe and catches "Debugging". */
const BLOCKED_CATEGORY_SUBSTR = ['debug', 'cheat', 'admin', 'developer'] as const

export function isBlocked(action: AvailableAction, extraPatterns: readonly string[] = []): boolean {
  const label = action.label
  const category = action.category
  const text = `${label} ${category}`.toLowerCase()
  if (BLOCKED_LABEL_RE.test(text)) return true
  const compact = text.replace(/[^a-z0-9]/g, '')
  if (BLOCKED_BRAND_STEMS.some((stem) => compact.includes(stem))) return true
  if (BLOCKED_CATEGORY_SUBSTR.some((sub) => category.toLowerCase().includes(sub))) return true
  return extraPatterns.some((p) => p !== '' && text.includes(p.toLowerCase()))
}

/** How many of the game's offered actions the safety gate withheld. Recorded per decision. */
export function countBlocked(
  actions: readonly AvailableAction[], extraBlocked: readonly string[] = [],
): number {
  return actions.filter((a) => isBlocked(a, extraBlocked)).length
}

/* ─── Utility scoring — shared by the ranker and the deterministic drive layer ─ */

/**
 * Lowercased need% map from sim_context.
 *
 * Only the current producer's finite numeric values enter scoring. An unreadable snapshot means
 * no visible motives; numeric strings and other alternate shapes are not interpreted.
 */
export function needsPct(simContext: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (typeof simContext !== 'object' || simContext === null) return out
  const raw = (simContext as Record<string, unknown>).needs
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k.toLowerCase()] = v
  }
  return out
}

export function hasCriticalNeed(simContext: unknown, critical: number): boolean {
  return Object.values(needsPct(simContext)).some((value) => value < critical)
}

export interface ScoreOptions {
  comfort?: number
  critical?: number
  recentIds?: readonly string[]
}

/**
 * How worth doing this action is right now. Baseline 1.0 so nothing scores zero; a low need
 * GATES rather than dominates, and a critical need hard-wins.
 */
export function scoreAction(
  action: AvailableAction, needs: Record<string, number>, opts: ScoreOptions = {},
): number {
  const { comfort = 55, critical = 20, recentIds = [] } = opts
  let score = 1
  for (const commodity of action.commodities) {
    const level = needs[commodity.toLowerCase()]
    if (level === undefined) continue
    if (level < critical) score += 100 + (critical - level)
    else if (level < comfort) score += comfort - level
  }
  // Novelty damping: deprioritise what the Sim just did, so it does not loop.
  const idx = recentIds.indexOf(action.id)
  if (idx >= 0) score *= idx === 0 ? 0.25 : 0.5
  return score
}

export interface RankOptions extends ScoreOptions {
  limit?: number
  extraBlocked?: readonly string[]
}

/** Filter for safety, then rank by need-utility. Stable: ties keep the game's original order. */
export function rankActions(
  actions: readonly AvailableAction[], simContext: unknown, opts: RankOptions = {},
): AvailableAction[] {
  const { limit = Number.POSITIVE_INFINITY, extraBlocked = [], ...scoreOpts } = opts
  const needs = needsPct(simContext)
  return actions
    .filter((a) => !isBlocked(a, extraBlocked))
    .map((a, i) => ({ a, i, s: scoreAction(a, needs, scoreOpts) }))
    .sort((x, y) => (y.s - x.s) || (x.i - y.i))
    .slice(0, limit)
    .map((x) => x.a)
}

/**
 * The drive layer serves the single lowest visible motive first. Utility and novelty may choose
 * between safe actions for that motive, but can never redirect survival toward a less-critical
 * need.
 */
export function bestAction(
  actions: readonly AvailableAction[], simContext: unknown,
  opts: RankOptions & { threshold: number },
): AvailableAction | null {
  const needs = needsPct(simContext)
  const lowest = Object.entries(needs).reduce<[string, number] | null>(
    (selected, current) => {
      if (selected === null) return current
      if (current[1] < selected[1]) return current
      if (current[1] > selected[1]) return selected
      return current[0] < selected[0] ? current : selected
    },
    null,
  )
  if (lowest === null) return null

  const [motive] = lowest
  const { extraBlocked = [] } = opts
  const candidates = actions.filter((action) =>
    !isBlocked(action, extraBlocked)
    && action.commodities.some((commodity) => commodity.toLowerCase() === motive),
  )
  const top = candidates
    .map((action, index) => ({ action, index, score: scoreAction(action, needs, opts) }))
    .sort((left, right) => (right.score - left.score) || (left.index - right.index))[0]
  if (top === undefined) return null
  return top.score >= opts.threshold ? top.action : null
}

/* ─── Prompt menu + the single dynamic tool ────────────────────────────────── */

export function formatActionMenu(actions: readonly AvailableAction[]): string {
  if (actions.length === 0) return ''
  const lines = ['', '=== WHAT YOU CAN DO RIGHT NOW ===']
  for (const a of actions) {
    lines.push(`[${a.id}] ${a.label}${a.target ? ` — ${a.target}` : ''}`)
  }
  lines.push('Pick ONE with act(action_id=…), or do nothing if none fits.')
  return lines.join('\n')
}

/** The one action tool. Its `action_id` enum is exactly the current menu. */
export function buildActTool(actions: readonly AvailableAction[]) {
  return {
    name: 'act',
    description:
      'Do one thing from the list of what you can do right now. Pick the action_id that best ' +
      'fits what you want to do. If nothing fits, do not call this tool.',
    parameters: {
      type: 'object',
      properties: {
        action_id: { type: 'string', enum: actions.map((a) => a.id) },
        reason: {
          type: 'string',
          description:
            'One sentence, present tense, in your own voice — what you want and why, e.g. ' +
            '"want to watch tv because I\'m bored". No menu labels, clocks, or technical jargon.',
        },
      },
      required: ['action_id', 'reason'],
    },
  } as const
}

export interface ToolCall { id?: string; name?: string; args?: Record<string, unknown> }

/**
 * THE authoritative safety gate on the model's output.
 *
 * Two rules, both load-bearing:
 *
 * 1. **Validity** — keep only `act` calls naming an id that was actually on the menu. A model
 *    naming anything else is not choosing to idle; record that as `rejected_action`, never as
 *    `noop`, or a real per-model failure mode disappears into the do-nothing bucket.
 *
 * 2. **Arity — at most ONE.** A body does one thing at a time. Nothing downstream can undo a
 *    second dispatch: the mod hands each call to the game, so two acts meant the Sim was told to
 *    cook and to sleep in the same tick, and the game resolved that race however it liked.
 *    It also corrupted the record — `decide.ts` names the decision after `actCalls[0]`, so
 *    `research.decision` claimed ONE action while the game had been sent several, and no query
 *    over that table could see the difference.
 *
 * Capping here rather than at the call sites is deliberate: this is the only function both the
 * first turn and the resumed turn pass their tool calls through, so one rule covers both. A model
 * that emits several acts is not corrected or reprompted — the first is taken and the rest are
 * dropped, exactly as a person acts on their first impulse.
 *
 * Nothing is lost from the research record. The model's FULL reply, every tool call included, is
 * already stored verbatim as the raw response on `research.llm_call`, so "how often does this model
 * try to do several things at once" stays answerable — it is just no longer answerable by watching
 * the Sim do them.
 */
export function safeActCalls(
  toolCalls: readonly ToolCall[] | null | undefined, actions: readonly AvailableAction[],
): ToolCall[] {
  const valid = new Set(actions.map((a) => a.id))
  return (toolCalls ?? [])
    .filter((candidate) =>
      candidate.name === 'act'
      && typeof candidate.args?.action_id === 'string'
      && valid.has(candidate.args.action_id))
    .slice(0, 1)
}

export type AutonomousOutput =
  | { kind: 'act'; call: ToolCall; sentence: string }
  | { kind: 'noop'; sentence: string }
  | { kind: 'rejected_action'; sentence: string }
  | { kind: 'malformed'; error: string }

/** Interpret authored model output after the safety boundary, identically on initial and resume. */
export function interpretAutonomousOutput(
  text: string | null | undefined,
  toolCalls: readonly ToolCall[] | null | undefined,
  actions: readonly AvailableAction[],
): AutonomousOutput {
  const safe = safeActCalls(toolCalls, actions)
  const selected = safe[0]
  if (selected !== undefined) {
    const reason = typeof selected.args?.reason === 'string' ? selected.args.reason.trim() : ''
    return reason === ''
      ? { kind: 'malformed', error: 'act call missing authored reason' }
      : { kind: 'act', call: selected, sentence: reason }
  }

  const authoredAct = (toolCalls ?? []).find((candidate) => candidate.name === 'act')
  if (authoredAct !== undefined) {
    const actionId = typeof authoredAct.args?.action_id === 'string'
      ? authoredAct.args.action_id.trim()
      : ''
    if (actionId === '') {
      return { kind: 'malformed', error: 'act call missing action id' }
    }
    const reason = typeof authoredAct.args?.reason === 'string'
      ? authoredAct.args.reason.trim()
      : ''
    return reason === ''
      ? { kind: 'malformed', error: 'unoffered act call missing authored reason' }
      : { kind: 'rejected_action', sentence: reason }
  }

  if ((toolCalls ?? []).length > 0) {
    return { kind: 'malformed', error: 'unexpected tool call' }
  }

  const sentence = text?.trim() ?? ''
  return sentence === ''
    ? { kind: 'malformed', error: 'noop missing authored sentence' }
    : { kind: 'noop', sentence }
}

export type SurvivalFallbackCause =
  | 'budget'
  | 'rate_cap'
  | 'provider_error'
  | 'model_unavailable'
  | 'critical_noop'

export type SurvivalFallbackOutcome = 'drive' | 'budget'

/** Research outcome when the deterministic survival layer does find an executable action. */
export function survivalFallbackOutcome(cause: SurvivalFallbackCause): SurvivalFallbackOutcome {
  switch (cause) {
    case 'budget':
    case 'rate_cap':
      return 'budget'
    case 'provider_error':
    case 'model_unavailable':
    case 'critical_noop':
      return 'drive'
  }
}

export function survivalFallbackDetail(
  cause: SurvivalFallbackCause,
  detail?: string | null,
): string {
  return detail ? `fallback:${cause}: ${detail}` : `fallback:${cause}`
}
