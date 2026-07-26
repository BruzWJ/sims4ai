import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  bestAction,
  dynamicActionsSchema,
  prepareDynamicActions,
  type DynamicActionScoreOptions,
} from './dynamic-actions'
import {
  lifeActionsSchema,
  prepareLifeActions,
} from './life-actions'
import {
  actionDescriptor,
  actionIdSchema,
  type ActionDescriptor,
  type ActionHealth,
  type ActionSource,
} from './action-descriptor'
import { asRecord } from './json'
import { wireUuidSchema } from './wire'

/** Owner contracts remain separate until this neutral wire integration boundary. */
export const availableActionsSchema = z.strictObject({
  dynamic: dynamicActionsSchema,
  life: lifeActionsSchema,
})
export type AvailableActions = z.infer<typeof availableActionsSchema>
export type AvailableAction = ActionDescriptor

export interface PreparedAvailableActions {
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
export interface ActionSection<T> {
  /** The object the section sits on. Only the room needs one: elsewhere the surface IS the object. */
  target: string
  /** The game's own root-resolved category, '' when the affordance tunes none. */
  category: string
  /** The exact line printed above the section — '' when neither level has anything to add. */
  heading: string
  actions: T[]
}

export interface ActionGroup<T> {
  source: string
  /** The exact line printed above the group: the surface, and what it is FOR. */
  heading: string
  sections: ActionSection<T>[]
}

/** Nearest first: what is on you, then what is in the room, then what costs a walk or a panel. */
const SOURCE_ORDER = ['phone', 'carrying', 'here', 'go', 'life'] as const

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
  life: 'LIFE — your own records: rewards, clubs, calendar, inventory',
}

export const ACTION_MENU_HEADER = '=== WHAT YOU CAN DO RIGHT NOW ==='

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
function menuWords(action: GroupableAction, heading: string): string {
  const named = action.target === ''
    || heading.toLowerCase().includes(action.target.toLowerCase())
  return `${action.label}${named ? '' : ` — ${action.target}`}`
}

/** Case and punctuation are the agent's to get wrong when it copies a line back; words are not. */
function spelling(words: string): string {
  return words.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

const REF_LETTERS = 'abcdefghijklmnopqrstuvwxyz'

/**
 * The reference the menu prints for its nth line: `a0`…`a9`, `b0`… — two characters, never more
 * until `z9`, after which the letter block simply grows (`aa0`…) so a longer menu still names every
 * line exactly once.
 */
function refAt(index: number): string {
  const letters: string[] = []
  for (let block = Math.floor(index / 10); block >= 0; block = Math.floor(block / 26) - 1) {
    letters.unshift(REF_LETTERS.charAt(block % 26))
  }
  return `${letters.join('')}${index % 10}`
}

/** One printed line: the reference the agent names it by, its words, and the action it means. */
export interface MenuAction<T> {
  ref: string
  /** Exactly what the line printed after the reference — the agent echoes it, the gate reads it. */
  words: string
  action: T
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
  return ['dynamic', 'life'].flatMap((branch) => {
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

/**
 * The one walk of the grouped menu: the lines it prints, and the reference each line carries.
 *
 * Both come out of the same loop, so the reference on a line and the action that line describes
 * cannot drift apart — there is no second traversal to keep in step.
 */
function menuEntries<T extends GroupableAction>(
  actions: readonly T[],
): { lines: string[]; refs: MenuAction<T>[] } {
  const lines: string[] = []
  const refs: MenuAction<T>[] = []
  for (const group of groupActions(actions)) {
    lines.push(group.heading)
    for (const section of group.sections) {
      if (section.heading !== '') lines.push(section.heading)
      for (const action of section.actions) {
        const ref = refAt(refs.length)
        const words = menuWords(action, section.heading)
        refs.push({ ref, words, action })
        lines.push(`[${ref}] ${words}`)
      }
    }
  }
  return { lines, refs }
}

/**
 * What this menu's references mean — read by the renderer, the tool's enum AND the gate.
 *
 * Menu-scoped, never descriptor-scoped: the same action is `a3` in one menu and `b1` in the next.
 * That costs nothing, because a reference only ever has to survive from the menu the agent read to
 * the answer it gave back, and the pure function that mints it is applied to the one `actions`
 * array all three share (§9).
 */
export function menuRefs<T extends GroupableAction>(actions: readonly T[]): MenuAction<T>[] {
  return menuEntries(actions).refs
}

/** Rendering needs no more than grouping does, so the panel can print a recorded menu verbatim. */
export function formatActionMenu(
  actions: readonly GroupableAction[],
  health: 'ready' | 'partial' | 'unavailable',
): string {
  const lines: string[] = []
  if (actions.length > 0) {
    lines.push('', ACTION_MENU_HEADER, ...menuEntries(actions).lines)
    lines.push('Pick ONE with act(action_id=…, label=…) copied from its line, '
      + 'or do nothing if none fits.')
  }
  if (health !== 'ready') {
    lines.push('', health === 'unavailable'
      ? 'Your immediate choices are unavailable right now.'
      : 'Some immediate choices may be missing.')
  }
  return lines.join('\n')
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
  return actions.dynamic.entries.length > 0 || actions.life.entries.length > 0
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
export function screenAvailableActions(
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
      ...prepareDynamicActions(screened.dynamic.entries, needs, options),
      ...prepareLifeActions(screened.life.entries),
    ],
    fallback: fallback === null ? null : actionDescriptor(fallback),
    health: combinedActionHealth(available.dynamic.health, available.life.health),
    unavailableReasons: [available.dynamic.health, available.life.health]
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
      'Do one thing from the list of what you can do right now. Copy the action_id in brackets at ' +
      'the start of its line, and everything printed after them on that same line — a pair taken ' +
      'from two different lines is dropped, and nothing happens. If nothing fits, do not call ' +
      'this tool.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action_id: { type: 'string', enum: menuRefs(actions).map((entry) => entry.ref) },
        label: {
          type: 'string',
          description: 'Everything printed after the brackets on that line, copied exactly.',
        },
        reason: {
          type: 'string',
          description:
            'One sentence, present tense, in your own voice — what you want and why, e.g. ' +
            '"want to watch tv because I\'m bored". No menu labels, clocks, or technical jargon.',
        },
      },
      required: ['action_id', 'label', 'reason'],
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
  const offered = new Set(menuRefs(actions).map((entry) => entry.ref))
  return calls
    .filter((call) => call.name === 'act'
      && typeof call.args?.['action_id'] === 'string'
      && offered.has(call.args['action_id']))
    .slice(0, 1)
}

export type ActionSelection =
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
export function interpretActArgs(
  value: unknown,
  actions: readonly AvailableAction[],
): ActionSelection {
  const args = asRecord(value) ?? {}
  const ref = args['action_id']
  if (typeof ref !== 'string' || ref === '' || ref !== ref.trim()) {
    return { kind: 'malformed', error: 'act call missing action_id' }
  }
  const echo = typeof args['label'] === 'string' ? args['label'].trim() : ''
  if (echo === '') return { kind: 'malformed', error: 'act call missing the label it read' }
  const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : ''
  if (reason === '') return { kind: 'malformed', error: 'act call missing authored reason' }
  if (Object.keys(args).length !== 3 || !Object.hasOwn(args, 'action_id')
      || !Object.hasOwn(args, 'label') || !Object.hasOwn(args, 'reason')) {
    return { kind: 'malformed', error: 'act call has invalid arguments' }
  }
  const line = menuRefs(actions).find((entry) => entry.ref === ref)
  return line === undefined || spelling(line.words) !== spelling(echo)
    ? { kind: 'rejected', reason }
    : { kind: 'selected', id: line.action.id, label: line.action.label, reason }
}
