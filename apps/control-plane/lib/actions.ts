import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  bestAction,
  dynamicActionsSchema,
  prepareDynamicActions,
  type DynamicActionScoreOptions,
} from './dynamic-actions'
import {
  actionDescriptor,
  actionIdSchema,
  type ActionDescriptor,
  type ActionHealth,
  type ActionSource,
} from './action-descriptor'
import { dialogActionsSchema } from './dialog-actions'
import { asRecord } from './json'
import { wireUuidSchema } from './wire'

/** Owner contracts remain separate until this neutral wire integration boundary. */
export const availableActionsSchema = z.strictObject({
  // The owner set is a CROSS-PROCESS contract: the mod's `available_actions._OWNERS` and this
  // object must name the same three, or every event is refused as a malformed envelope. Adding an
  // owner on one side only is exactly how that happened once.
  dialog: dialogActionsSchema,
  dynamic: dynamicActionsSchema,
})
export type AvailableActions = z.infer<typeof availableActionsSchema>
export type AvailableAction = ActionDescriptor

interface PreparedAvailableActions {
  actions: AvailableAction[]
  fallback: AvailableAction | null
  health: 'ready' | 'partial' | 'unavailable'
  unavailableReasons: string[]
  blocked: number
}

interface CandidateToolCall {
  name?: string
  args?: Record<string, unknown>
}

export const actDispatchSchema = z.strictObject({
  id: wireUuidSchema,
  name: z.literal('act'),
  args: z.strictObject({
    action_id: actionIdSchema,
    reason: z.string(),
    preempt: z.boolean(),
  }),
})
export type ActDispatch = z.infer<typeof actDispatchSchema>

export function createActDispatch(
  actionId: string,
  reason: string,
  preempt: boolean,
): ActDispatch {
  return {
    id: randomUUID(),
    name: 'act',
    args: { action_id: actionId, reason, preempt },
  }
}

/** All grouping reads, and all any recorded menu — however old — is guaranteed to carry. */
export interface GroupableAction {
  id: string
  label: string
  target: string
  source: string
  group: string
}

/** One heading and the actions under it, ready to print. */
interface ActionSection<T> {
  /** The object the section sits on. Only the room needs one: elsewhere the surface IS the object. */
  target: string
  /** The game's own root-resolved category, '' when the affordance tunes none. */
  category: string
  /** The exact line printed above the section — '' when neither level has anything to add. */
  heading: string
  actions: T[]
}

interface ActionGroup<T> {
  source: string
  /** The exact line printed above the group: the surface, and what it is FOR. */
  heading: string
  sections: ActionSection<T>[]
}

/**
 * Nearest first: a choice already being asked of you, then what is on you, then the room, then
 * what costs a walk. A standing window is first because it is the only thing that is modal —
 * while one is open it is the whole menu anyway.
 */
const SOURCE_ORDER = ['dialog', 'phone', 'carrying', 'here', 'go'] as const

function sourceRank(source: string): number {
  const rank = SOURCE_ORDER.indexOf(source as ActionSource)
  return rank < 0 ? SOURCE_ORDER.length : rank
}

/**
 * What each surface IS, in one line.
 *
 * A label alone never says whether a choice needs a walk, a phone, or nothing at all — which is
 * exactly what a Sim weighing "call Mum" against "go to the gym" has to know before it picks.
 */
const SOURCE_HEADING: Record<ActionSource, string> = {
  phone: 'PHONE — in your pocket; reaches anyone, anywhere, without moving',
  carrying: 'CARRYING — already in your hands and pockets',
  here: 'HERE — in the room with you; you walk over and use it',
  go: 'GO — somewhere else on the map; the walk itself takes time',
  dialog: 'BEING ASKED — a choice already in front of you, waiting on an answer',
}


function sourceHeading(source: string): string {
  return Object.hasOwn(SOURCE_HEADING, source)
    ? SOURCE_HEADING[source as ActionSource]
    : source.toUpperCase()
}

/** L2 then L3, minus a category that only says the object's own name again ("Grill · grill"). */
function sectionHeading(target: string, category: string): string {
  const parts = [target, category].filter((part) => part !== '')
  return parts
    .filter((part, index) => !parts.some(
      (other, earlier) => earlier < index && other.toLowerCase().includes(part.toLowerCase()),
    ))
    .join(' · ')
}

/**
 * The words one line prints for its action: its label, and the object when the heading above it
 * did not already name one.
 *
 * These are what the agent is asked to copy back, so these are what the gate compares. A label
 * ALONE does not name a line — a menu offers "Chat" once per Sim it can reach and "Travel" once
 * per lot — and an echo that cannot tell two lines apart cannot catch a slip between them (§9).
 */
/**
 * What one option is CALLED to the agent — and it must stand on its own.
 *
 * This used to drop the object whenever the section heading already named it, which was right
 * when the menu was printed with its headings above the lines. The options now live in the tool's
 * enum: a flat list of strings with no headings anywhere near them. Suppressing the object there
 * hands the agent "Cook Hot Dogs" with no way to know WHICH grill, and collapses the same
 * affordance on two objects into one value it cannot choose between.
 */
/** Case and punctuation are the agent's to get wrong when it copies a line back; words are not. */
function spelling(words: string): string {
  return words.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function menuWords(action: GroupableAction): string {
  // A target that only repeats the label names nothing extra, and printing it anyway produced
  // "Francisco Orozco — Francisco Orozco" and "object_tvWallHIGH2x1_01 — object_tvWallHIGH2x1_01"
  // in live turns: the same words twice, which reads as two things when it is one.
  const named = action.target === '' || spelling(action.target) === spelling(action.label)
  return named ? action.label : `${action.label} — ${action.target}`
}


/**
 * Group one flat menu the way a player sees it, so the prompt and the panel can never diverge.
 *
 * Pure and order-preserving: within a section the caller's ranking survives untouched, and a
 * section keeps the place its first action gave it. Only the surfaces are reordered, into
 * SOURCE_ORDER — presentation, and stable for the same input.
 */
export function groupActions<T extends GroupableAction>(
  actions: readonly T[],
): ActionGroup<T>[] {
  const groups = new Map<string, ActionGroup<T>>()
  const sections = new Map<string, ActionSection<T>>()
  for (const action of actions) {
    // Only the room needs its object named: on every other surface the surface IS the object.
    const target = action.source === 'here' ? action.target : ''
    const key = `${action.source}\n${target}\n${action.group}`
    let section = sections.get(key)
    if (section === undefined) {
      section = {
        target,
        category: action.group,
        heading: sectionHeading(target, action.group),
        actions: [],
      }
      sections.set(key, section)
      let group = groups.get(action.source)
      if (group === undefined) {
        group = { source: action.source, heading: sourceHeading(action.source), sections: [] }
        groups.set(action.source, group)
      }
      // An object keeps the place its first action gave it AND every pie menu it tunes: a
      // piano whose songs, lessons and stool arrived interleaved is still one piano to walk to.
      const last = group.sections.findLastIndex((other) => other.target === target)
      group.sections.splice(last < 0 ? group.sections.length : last + 1, 0, section)
    }
    section.actions.push(action)
  }
  return [...groups.values()]
    .sort((left, right) => sourceRank(left.source) - sourceRank(right.source))
}

/**
 * Read a recorded `available_actions` menu back into groupable rows.
 *
 * The panel shows the RAW pre-denylist menu, so it cannot reuse the prepared list — it re-reads the
 * stored jsonb, defensively, and groups it through the very same `groupActions` the prompt used.
 * A row recorded before the mod named its surface falls back to its wire branch, which is the only
 * surface it ever knew.
 */
export function offeredActions(actionMenu: unknown): GroupableAction[] {
  const menu = asRecord(actionMenu)
  if (menu === null) return []
  // Every branch a RECORDED menu can carry, which is not the same set the mod emits today.
  // `life` was a live owner until it was deleted for offering an infant five parties it could not
  // host; turns recorded before that still have the branch, and the timeline must still render
  // them. This is reading the historical record, not tolerating two live shapes.
  return ['dialog', 'dynamic', 'life'].flatMap((branch) => {
    const entries = asRecord(menu[branch])?.['entries']
    return (Array.isArray(entries) ? entries : [])
      .map((entry) => offeredAction(entry, branch))
      .filter((entry) => entry !== null)
  })
}

function offeredAction(value: unknown, branch: string): GroupableAction | null {
  const entry = asRecord(value)
  if (entry === null || typeof entry['id'] !== 'string') return null
  const text = (key: string, fallback: string): string =>
    typeof entry[key] === 'string' ? entry[key] : fallback
  return {
    id: entry['id'],
    label: text('label', entry['id']),
    target: text('target', ''),
    source: text('source', branch),
    group: text('category', ''),
  }
}

/** Rendering needs no more than grouping does, so the panel can print a recorded menu verbatim. */
/**
 * What the prompt says about reach — which is now almost nothing.
 *
 * The options themselves live in the tool (`buildActTool`), where they are the only values the
 * model may choose. Printing them here as well made the prompt carry a second copy of the same
 * list purely as a legend for two-character handles, and that legend WAS the reason the agent had
 * to be taught to copy lines back. All that is left is the honest caveat when the scan came back
 * degraded, because a tool schema has nowhere to say "and some of this is missing".
 */
export function formatActionMenu(
  _actions: readonly GroupableAction[],
  health: 'ready' | 'partial' | 'unavailable',
): string {
  if (health === 'ready') return ''
  return health === 'unavailable'
    ? '\nNothing around you is within reach just now.'
    : '\nSome of what is around you is out of reach just now.'
}

export function combinedActionHealth(
  dynamic: ActionHealth,
  life: ActionHealth,
): 'ready' | 'partial' | 'unavailable' {
  if (dynamic.status === 'unavailable' && life.status === 'unavailable') return 'unavailable'
  if (dynamic.status === 'ready' && life.status === 'ready') return 'ready'
  return 'partial'
}

export function hasAvailableActions(actions: AvailableActions): boolean {
  return actions.dynamic.entries.length > 0 || actions.dialog.entries.length > 0
}

/** All a denylist decision reads, and all every enumeration source has in common. */
interface ScreenableAction {
  label: string
  category: string
}

const BLOCKED_LABEL_RE =
  /\b(die|death|kill|murder|reset\s*(sim|object)?|delete|motherlode|rosebud|kaching|cheat|debug|set\s*money|money\s*cheat|age\s*up|set\s*age|make\s*(a\s*)?ghost|resurrect|possess|add\s*to\s*(active\s*)?family)\b/i
const BLOCKED_BRAND_STEMS = [
  'wicked', 'mccc', 'mccommand', 'mastercontroller', 'nisa', 'sacrificial',
  'testingcheats', 'cheatcode', 'basemental',
] as const
const BLOCKED_CATEGORY_SUBSTR = ['debug', 'cheat', 'admin', 'developer'] as const

export function isBlocked(
  action: ScreenableAction,
  extraPatterns: readonly string[] = [],
): boolean {
  const text = `${action.label} ${action.category}`.toLowerCase()
  if (BLOCKED_LABEL_RE.test(text)) return true
  const compact = text.replace(/[^a-z0-9]/g, '')
  if (BLOCKED_BRAND_STEMS.some((stem) => compact.includes(stem))) return true
  if (BLOCKED_CATEGORY_SUBSTR.some((part) => action.category.toLowerCase().includes(part)))
    return true
  return extraPatterns.some((pattern) => pattern !== '' && text.includes(pattern.toLowerCase()))
}

/**
 * The one denylist choke point: nothing any source enumerated reaches owner policy unscreened.
 *
 * Branches are screened by iteration, never by name, so a source added to the wire contract later
 * is filtered by construction — there is no per-source call to forget.
 */
function screenAvailableActions(
  available: AvailableActions,
  blockedPatterns: readonly string[],
): { screened: AvailableActions; blocked: number } {
  let blocked = 0
  const screened = Object.fromEntries(Object.entries(available).map(([source, branch]) => {
    const entries = (branch.entries as readonly ScreenableAction[])
      .filter((entry) => !isBlocked(entry, blockedPatterns))
    blocked += branch.entries.length - entries.length
    return [source, { ...branch, entries }]
  })) as AvailableActions
  return { screened, blocked }
}

/**
 * Preserve owner policy until both branches have been projected to the neutral agent contract.
 *
 * Every source is denylisted first. Only motive ranking and survival fallback stay dynamic-owned;
 * life actions remain untouched by those. Callers receive no owner tag or owner-specific branch
 * to inspect.
 */
export function prepareAvailableActions(
  available: AvailableActions,
  needs: Record<string, number>,
  options: DynamicActionScoreOptions,
  blockedPatterns: readonly string[],
): PreparedAvailableActions {
  const { screened, blocked } = screenAvailableActions(available, blockedPatterns)
  const fallback = bestAction(screened.dynamic.entries, needs, options)
  return {
    actions: [
      // A standing window first: it is modal, so when it has entries it is the whole menu anyway,
      // and motive ranking has no business reordering an answer the game is waiting on.
      ...screened.dialog.entries.map(actionDescriptor),
      ...prepareDynamicActions(screened.dynamic.entries, needs, options),
    ],
    fallback: fallback === null ? null : actionDescriptor(fallback),
    health: combinedActionHealth(available.dynamic.health, available.dialog.health),
    unavailableReasons: [available.dynamic.health, available.dialog.health]
      .filter((ownerHealth) => ownerHealth.status === 'unavailable')
      .flatMap((ownerHealth) => ownerHealth.reasons),
    blocked,
  }
}

/** The one action tool. Its `action_id` enum is exactly the references the current menu printed. */
export function buildActTool(actions: readonly AvailableAction[]) {
  return {
    name: 'act',
    description:
      'Do one thing that is within your reach. Some of these are a thing you pick up, use or say; '
      + 'others open into what that thing offers, and opening one costs you nothing and no time. '
      + 'If nothing fits, do not call this at all.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // THE OPTIONS ARE HERE, not in a list the model has to cross-reference. They used to be
        // two-character handles — `a0`, `b1` — which meant nothing on their own, so the prompt had
        // to carry a printed legend mapping handle to thing, and the model had to copy the thing
        // back so a drifted handle could be caught. Naming the thing itself makes all of that
        // unnecessary: there is no handle to drift, and a value that is not on this list cannot be
        // chosen at all.
        doing: { type: 'string', enum: menuOptions(actions).map((option) => option.words) },
        reason: {
          type: 'string',
          description:
            'One sentence, present tense, in your own voice — what you want and why, e.g. '
            + '"want to watch tv because I\'m bored". No clocks, no technical words.',
        },
      },
      required: ['doing', 'reason'],
    },
  } as const
}

/**
 * Keep only model calls authorized by the exact offered menu, then cap body work to one.
 *
 * Membership comes before argument interpretation so an invented or incomplete call cannot hide
 * a later offered choice. An offered call remains authoritative even when another required
 * argument is malformed; `interpretActArgs` owns that contract.
 */
export function safeActCalls<T extends CandidateToolCall>(
  calls: readonly T[],
  actions: readonly AvailableAction[],
): T[] {
  const offered = new Set(menuOptions(actions).map((option) => spelling(option.words)))
  return calls
    .filter((call) => call.name === 'act'
      && typeof call.args?.['doing'] === 'string'
      && offered.has(spelling(call.args['doing'])))
    .slice(0, 1)
}

type ActionSelection =
  | { kind: 'selected'; id: string; label: string; reason: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'malformed'; error: string }

/**
 * Strict membership gate for the combined public `act` menu, on the PAIR the menu printed.
 *
 * A reference is two characters, so a slip lands on a live neighbour where a slipped hash landed
 * nowhere at all — the echoed label is what closes that back up: a reference and a label that were
 * never on one line are not a choice anybody was offered. The pick resolves back to the action's
 * own opaque id, which is what the record, recency, dedupe and the mod's own resolvers all key on;
 * the reference never leaves this menu.
 */
/**
 * Every option this menu offers, each named by the thing it is.
 *
 * Uniqueness matters: two Sims both offer "Chat", so a value carries what it acts on. Built from
 * the ONE actions array the tool schema, the gate and the researcher's view all share, so the set
 * the model may choose from and the set the server will accept cannot disagree.
 */
export function menuOptions<T extends GroupableAction>(
  actions: readonly T[],
): { words: string; action: T }[] {
  const options: { words: string; action: T }[] = []
  const taken = new Set<string>()
  for (const group of groupActions(actions)) {
    for (const section of group.sections) {
      for (const action of section.actions) {
        let words = menuWords(action)
        if (taken.has(spelling(words))) {
          // Two things that read identically are still two things; the surface separates them.
          const qualified = `${words} (${group.source})`
          words = taken.has(spelling(qualified)) ? `${qualified} ${options.length}` : qualified
        }
        taken.add(spelling(words))
        options.push({ words, action })
      }
    }
  }
  return options
}

export function interpretActArgs(
  value: unknown,
  actions: readonly AvailableAction[],
): ActionSelection {
  const args = asRecord(value) ?? {}
  const doing = typeof args['doing'] === 'string' ? args['doing'].trim() : ''
  if (doing === '') return { kind: 'malformed', error: 'act call missing what it is doing' }
  const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : ''
  if (reason === '') return { kind: 'malformed', error: 'act call missing authored reason' }
  if (Object.keys(args).length !== 2
      || !Object.hasOwn(args, 'doing') || !Object.hasOwn(args, 'reason')) {
    return { kind: 'malformed', error: 'act call has invalid arguments' }
  }
  // The value IS the identity, so there is nothing to cross-check it against — a thing that was
  // never offered simply is not here.
  const chosen = menuOptions(actions).find((option) => spelling(option.words) === spelling(doing))
  return chosen === undefined
    ? { kind: 'rejected', reason }
    : { kind: 'selected', id: chosen.action.id, label: chosen.action.label, reason }
}
