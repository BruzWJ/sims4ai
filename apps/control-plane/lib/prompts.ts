/**
 * The Sim's personality architecture.
 *
 * Ported from the Python prompt builder, since deleted (the memory layer it also carried is gone —
 * nothing ever produced it, so the prompt advertised a section that was always empty; from
 * `memory/hooks.py`, which that module composes and which has no other home on this side).
 *
 * ─── THE LAYERING IS THE POINT ───────────────────────────────────────────────
 * The prompt is assembled from labelled layers in a fixed order, and the order is a decision:
 *
 *   1. SELF               — the self-concept. There is exactly ONE. It was previously picked by
 *                           a `mode`, and the alternative told the Sim it had a PLAYER whose
 *                           orders it could not override — on the autonomous decision path. A
 *                           player-directed Sim is not living its own life, so that was not an
 *                           arm of the experiment but a corrupted one.
 *   2. CHARACTER SHEET    — who you are, STABLE. Traits, age, career, skills, relationships,
 *                           plus the human-authored profile. Answers "who am I" once, up top,
 *                           so the model never has to re-derive it from scattered state.
 *   3. RIGHT NOW          — VOLATILE. Mood, needs, what you're doing, time, funds. Kept apart
 *                           from identity so "what changed since last turn" is obvious at a
 *                           glance instead of being diffed out of one flat blob.
 *   4. GOALS    — direction.
 *   5. RECENT LIFE        — the last events the Sim carries. THE continuity layer, and the only
 *                           one: there is no separate memory. It is rebuilt from the record every
 *                           turn, never stored, so no model can forget to write it or buy more of
 *                           it by being verbose.
 *   6. ACTION MENU        — what the Sim can actually do right now.
 *   7. EVENT              — LAST, always. The triggering event is the thing the model has to
 *                           react to, and it sits closest to the generation boundary.
 *
 * The whole design exists so the model spends its attention on "what should I do" rather than
 * "who am I".
 *
 * ─── EMPTY SECTIONS ARE OMITTED ENTIRELY ─────────────────────────────────────
 * Every builder returns `''` when it has nothing to say — never a bare header. A header with no
 * body costs tokens on EVERY call, teaches the model that sections may be empty, and dilutes the
 * ones that are real.
 *
 * ─── TOLERANT INPUT ──────────────────────────────────────────────────────────
 * `simContext` and `event` come from the GAME. A pack update that changes a shape must degrade a
 * section, never throw out of an unattended run — so everything here is `unknown`-tolerant and
 * skips what it cannot read (same rule as `needsPct` in ./actions).
 */
import { formatActionMenu, type AvailableAction } from './actions'

/* ─── the self-concept ─────────────────────────────────────────────────────── */

export const BASE_PERSONALITY_AUTONOMOUS = `You are a person living your own life.

You have a body, a home, work, people you know, and your own opinions about all of it. Nobody
directs you. Things happen around you that you did not choose, and sometimes a thought arrives
uninvited — you can act on any of it, or let it pass.

What follows is what you are aware of right now. Never talk about it as information, never say
where it came from, and never spend words working out who you are — you already know.

Think and speak in short plain sentences, first person, one to three at a time.`

/**
 * The decision preamble for the autonomous path. Only ever appended by
 * {@link buildAutonomousPrompt}: it tells the model that this turn is a REACTION, not a chat.
 */
export const AUTONOMOUS_DECISION = `Something has your attention. Decide what you do about it.

- To do something, call exactly one tool. One thing at a time — you have one body.
- To do nothing, call nothing. Doing nothing is a real answer, not a failure to answer.
- EITHER WAY, say it in ONE first-person, present-tense sentence — what you want and why
  ("want to watch tv because I'm restless"; "too tired to cook, letting it pass"). Always give the
  reason, even when you do nothing. No menu labels, no clock or game words. That one line is what
  you will remember later.`


/**
 * Reframe a human `ai.chat` message as an intrusive thought.
 *
 * The human is NOT a player and does not issue orders — a message is a
 * thought that surfaced, which the Sim may act on or dismiss. Stripping this framing turns
 * the Sim back into a servant taking orders, which is the one thing this platform must never
 * measure — a player-directed Sim is not living its own life.
 */
export function frameIntrusiveThought(message: string): string {
  return (
    `An intrusive thought surfaces in your mind: "${message}"\n` +
    'You are living your own life autonomously. You may act on this thought or let it pass — ' +
    'it is NOT a command and no one is making you do anything.'
  )
}

/* ─── tolerant readers ─────────────────────────────────────────────────────── */

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null

/** Scalar → display string. Objects and arrays are skipped rather than stringified as `[object …]`. */
const asScalar = (v: unknown): string | null => {
  if (typeof v === 'string') return v === '' ? null : v
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null
  if (typeof v === 'boolean') return String(v)
  return null
}

/** Truthy-scalar, matching the Python `if ctx.get(k)` guards: `0` and `''` are absent, not zero. */
const asTruthyScalar = (v: unknown): string | null => {
  if (typeof v === 'number' && v === 0) return null
  if (typeof v === 'boolean' && !v) return null
  return asScalar(v)
}

const asStringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(asScalar).filter((x): x is string => x !== null) : []

const trimmed = (v: string | undefined): string => (v ?? '').trim()

/**
 * JSON with non-finite numbers nulled (docs/PORTING.md §B4). `NaN`/`Infinity` are valid JS and
 * invalid JSON; here they would also put the literal token `NaN` in front of the model.
 */
const safeJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    typeof x === 'number' && !Number.isFinite(x) ? null : x
  ) ?? ''

/* ─── section builders ─────────────────────────────────────────────────────── */

/** Needs are shown with a word, not just a number — models act on "critical!" far more reliably. */
export function needTag(value: number): string {
  if (value < 20) return 'critical!'
  if (value < 40) return 'low'
  if (value < 70) return 'okay'
  return 'great'
}

export const CHARACTER_SHEET_HEADER = '=== CHARACTER SHEET · who you are (stable) ==='
export const LIVE_STATE_HEADER = '=== RIGHT NOW · live state (changes constantly) ==='
export const RECENT_LIFE_HEADER = "=== RECENT LIFE · what you've been doing, and why ==="
export const EVENT_HEADER = '=== EVENT ==='

/**
 * LAYER 1 — the STABLE "who you are" block.
 *
 * Game-authoritative and slow-changing (name/age/traits/career/skills/relationships) plus the
 * human-authored `profile` (backstory + values). Stated once, up top, so the model is not
 * re-deriving its own identity out of live state on every single turn.
 */
export function formatCharacterSheet(simContext: unknown, soul = ''): string {
  const ctx = asRecord(simContext) ?? {}
  const body: string[] = []

  const identity: string[] = []
  for (const key of ['sim_name', 'age'] as const) {
    const v = asTruthyScalar(ctx[key])
    if (v !== null) identity.push(v)
  }
  const traits = asStringList(ctx['traits'])
  if (traits.length > 0) identity.push(`Traits: ${traits.join(', ')}`)
  if (identity.length > 0) body.push(identity.join(' · '))

  // The Sim's own stated life goal. Rendered from the live context, never from the soul — the
  // game owns it and it changes when the Sim completes or switches aspiration.
  // The Sim's active life goal and how far along it is — read live from the game, which tracks
  // progress only for the aspiration the Sim is actually pursuing.
  const asp = asRecord(ctx['aspiration'])
  if (asp !== null) {
    const name = asTruthyScalar(asp['name'])
    if (name !== null) {
      if (asp['complete'] === true) {
        body.push(`Life goal: ${name} — reached it`)
      } else {
        const milestone = asTruthyScalar(asp['milestone'])
        const progress = typeof asp['progress'] === 'number' ? asp['progress'] : null
        const pct = progress === null ? '' : ` (${Math.round(progress * 100)}%)`
        body.push(milestone === null ? `Working towards: ${name}` : `Working towards: ${name} — ${milestone}${pct}`)
      }
    }
  }

  const prefs = asRecord(ctx['preferences'])
  if (prefs !== null) {
    const likes = asStringList(prefs['likes'])
    const dislikes = asStringList(prefs['dislikes'])
    if (likes.length > 0) body.push(`Likes: ${likes.join(', ')}`)
    if (dislikes.length > 0) body.push(`Dislikes: ${dislikes.join(', ')}`)
  }

  const career = asRecord(ctx['career'])
  if (career !== null && Object.keys(career).length > 0) {
    const name = asScalar(career['name']) ?? '?'
    const level = asScalar(career['level']) ?? '0'
    body.push(`Career: ${name} (lvl ${level})`)
  }

  const skills = asRecord(ctx['skills'])
  if (skills !== null && Object.keys(skills).length > 0) {
    const parts = Object.entries(skills)
      .map(([k, v]) => {
        const level = asScalar(v)
        return level === null ? null : `${k} ${level}`
      })
      .filter((x): x is string => x !== null)
    if (parts.length > 0) body.push(`Skills: ${parts.join(', ')}`)
  }

  const relationships = ctx['relationships']
  if (Array.isArray(relationships) && relationships.length > 0) {
    const ties = relationships
      .map((r) => {
        const tie = asRecord(r)
        if (tie === null) return null
        const name = asScalar(tie['name']) ?? '?'
        const friendship = asScalar(tie['friendship']) ?? '0'
        const romance = asScalar(tie['romance']) ?? '0'
        return `${name} (friend ${friendship}/romance ${romance})`
      })
      .filter((x): x is string => x !== null)
    if (ties.length > 0) body.push(`Close ties: ${ties.join(', ')}`)
  }

  const bio = soul.trim()
  if (bio !== '') body.push(bio)

  if (body.length === 0) return ''
  return `\n\n${CHARACTER_SHEET_HEADER}\n${body.join('\n')}`
}

/**
 * LAYER 2 — the VOLATILE "right now" block.
 *
 * Only fast-changing state belongs here. The "Doing / Queued" line is emitted unconditionally
 * (as `Idle` / `—` when there is nothing) because "the Sim is doing nothing" is a decision-
 * relevant fact, and a silently missing line reads as unknown rather than as idle.
 */
export function formatLiveState(simContext: unknown): string {
  const ctx = asRecord(simContext)
  if (ctx === null || Object.keys(ctx).length === 0) return ''
  const body: string[] = []

  const mood = asRecord(ctx['mood'])
  if (mood !== null && Object.keys(mood).length > 0) {
    const name = asScalar(mood['name']) ?? 'Neutral'
    const intensity = asScalar(mood['intensity']) ?? '0'
    body.push(`Mood: ${name} (${intensity}/3)`)
  }

  const needs = asRecord(ctx['needs'])
  if (needs !== null && Object.keys(needs).length > 0) {
    const bars = Object.entries(needs)
      .map(([need, raw]) => {
        const value = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isFinite(value)) return null
        return `${need} ${value}% ${needTag(value)}`
      })
      .filter((x): x is string => x !== null)
    if (bars.length > 0) body.push(`Needs: ${bars.join(' · ')}`)
  }

  const doing = asScalar(ctx['current_action']) ?? 'Idle'
  const queued = asStringList(ctx['queued_actions'])
  body.push(`Doing: ${doing} | Queued: ${queued.length > 0 ? queued.join(', ') : '—'}`)

  const world = asRecord(ctx['world']) ?? {}
  const worldBits: string[] = []
  const simTime = asTruthyScalar(world['sim_time'])
  if (simTime !== null) worldBits.push(`day ${asScalar(world['day']) ?? '?'}, ${simTime}`)
  // Key presence, not truthiness: a household with §0 is very much worth telling the Sim about.
  if ('household_funds' in world) worldBits.push(`§${asScalar(world['household_funds']) ?? '0'}`)
  const atWork = ctx['at_work']
  if (atWork !== undefined && atWork !== null) worldBits.push(atWork ? 'at work: yes' : 'at work: no')
  // No player is mentioned. The Sim can notice the walls changing around it; it cannot be told
  // that an operator is doing it, because from inside its own life there is no operator.
  if (world['build_mode']) worldBits.push('the walls and furniture around you are being rearranged')
  if (worldBits.length > 0) body.push(worldBits.join(' · '))

  if (body.length === 0) return ''
  return `\n\n${LIVE_STATE_HEADER}\n${body.join('\n')}`
}

/** LAYER 3a — direction (goals.md + routine.md), in its own labelled place. */


/**
 * LAYER 5 — the continuity layer.
 *
 * Named for what it does (wraps text in a header) rather than `formatRecentLife`, which is what
 * `recent-life.ts` calls the function that RENDERS entries into that text. Two different jobs
 * sharing one name meant an import could silently pick the wrong one — they take different
 * argument types, so only the type checker stood between that and a malformed prompt.
 */
export function recentLifeLayer(text = ''): string {
  const body = text.trim()
  return body === '' ? '' : `\n\n${RECENT_LIFE_HEADER}\n${body}`
}

/**
 * A recalled memory. Providers return their own shapes, so the text may arrive as a bare string
 * or on a `.text` field — both are accepted rather than making the prompt depend on which
 * provider happens to be configured.
 */
export interface Memory {
  text: string
  score?: number | undefined
  metadata?: Record<string, unknown> | undefined
}


/** The triggering event. Shape is the mod's, so both fields are read defensively. */
export interface PromptEvent {
  type?: unknown
  payload?: unknown
}

/**
 * Hard ceiling on the rendered event payload.
 *
 * The payload is the ONE prompt layer built from a value we do not control: it is whatever the mod
 * put in the body, and on the chat path it is the player's own typed message (`/v1/chat` sets
 * `payload: { message }` with no length bound). Every other layer is derived from our own tables or
 * from an enumerated action menu, and is bounded by construction.
 *
 * Uncapped it is billed, per event, forever, against a per-Sim USD budget — and a long enough
 * payload pushes the layers that carry the Sim's identity toward the edge of the window, so the
 * cheapest text in the prompt evicts the most valuable. 600 chars is what the original builder
 * used; the cap was lost in the port to this module and is restored here.
 */
const MAX_PAYLOAD_CHARS = 600

/**
 * The EVENT block — ALWAYS the final layer of an autonomous prompt.
 *
 * `payload` is rendered only when it has content: `details: {}` is noise that teaches the model
 * the field is usually meaningless.
 */
export function formatEventBlock(event: PromptEvent | null | undefined): string {
  const src = asRecord(event) ?? {}
  const type = asScalar(src['type']) ?? 'event'
  let block = `\n\n${EVENT_HEADER}\ntype: ${type}`
  const payload = src['payload']
  const rec = asRecord(payload)
  const hasContent = Array.isArray(payload)
    ? payload.length > 0
    : rec !== null && Object.keys(rec).length > 0
  if (hasContent) {
    const rendered = safeJson(payload) ?? ''
    // Truncation is MARKED. A silently clipped payload reads to the model as a complete one, so it
    // answers a question it only saw the first 600 characters of and never signals the shortfall.
    block +=
      rendered.length > MAX_PAYLOAD_CHARS
        ? `\ndetails: ${rendered.slice(0, MAX_PAYLOAD_CHARS)}… (truncated)`
        : `\ndetails: ${rendered}`
  }
  return block
}

/* ─── the prompts ──────────────────────────────────────────────────────────── */

export interface PromptInput {
  /** The game-supplied context blob. Read defensively — the GAME owns this shape. */
  simContext?: unknown
  /** The agent-written soul — what the Sim has concluded about itself. */
  soul?: string | undefined
  /** The compressed older past: past stages + earlier weeks. Rendered as the MEMORIES layer. */
  memories?: string | undefined
  /** The last few journal lines. */
  recentJournal?: string | undefined
  /**
   * A pre-formatted menu (what the sidecar passed). Takes precedence over `actions`; supply
   * whichever you have. Callers holding raw affordances can pass `actions` instead and the menu
   * is built with the canonical `formatActionMenu` from ./actions.
   */
  actionMenu?: string | undefined
  actions?: readonly AvailableAction[] | undefined
}

const menuOf = (input: PromptInput): string =>
  input.actionMenu !== undefined && input.actionMenu !== ''
    ? input.actionMenu
    : formatActionMenu(input.actions ?? [])

/** The layers shared by both prompts, in their fixed order. Everything empty drops out. */
const commonLayers = (input: PromptInput): string =>
  formatCharacterSheet(input.simContext, trimmed(input.soul)) +
  formatLiveState(input.simContext) +
  memoriesLayer(trimmed(input.memories)) +
  recentLifeLayer(trimmed(input.recentJournal)) +
  menuOf(input)

/**
 * The prompt used outside a decision turn: the same layers, without the decision preamble
 * and without an event.
 *
 * Deliberately the same layered layout as the autonomous prompt, minus the decision preamble and
 * the event: identity and direction must read identically whether the Sim is being chatted with
 * or living on its own, or the two paths drift into two different characters.
 */
export function buildSystemPrompt(input: PromptInput = {}): string {
  return BASE_PERSONALITY_AUTONOMOUS + commonLayers(input)
}

/**
 * The AUTONOMOUS DECISION prompt.
 *
 * Same layers, wrapped by the decision preamble at the top and the EVENT at the very bottom. The
 * event goes last on purpose: it is what the model must react to, so it sits closest to the
 * generation boundary rather than being buried above the Sim's skill list.
 */
export function buildAutonomousPrompt(
  input: PromptInput & { event?: PromptEvent | null | undefined } = {}
): string {
  return (
    BASE_PERSONALITY_AUTONOMOUS +
    '\n\n' +
    AUTONOMOUS_DECISION +
    commonLayers(input) +
    formatEventBlock(input.event)
  )
}

/* ─── the reflection ───────────────────────────────────────────────────────── */

/**
 * How much of itself a person can hold at once.
 *
 * A cap, not a budget. Without one the soul grows every week until it crowds out RIGHT NOW and
 * RECENT LIFE — and a self-description that never forgets anything is not a person, it is a log.
 * Being forced to drop something to add something is what makes the choice mean anything.
 */
export const SOUL_MAX_LINES = 12
export const SOUL_MAX_CHARS = 1_200

/**
 * The prompt a Sim answers about itself, roughly once a week of its own life.
 *
 * No game, no simulation, no player — the same rule as every other prompt here, and it matters
 * more in this one than anywhere else: a self-concept written by something that knows it is a
 * character in a game is not the thing being measured.
 *
 * AMENDMENT, not rewrite. Handing back the current text and asking for a revision is what lets a
 * self-understanding accumulate; regenerating it from scratch each week produces a different
 * person every time and nothing ever compounds.
 */

/**
 * The weekly reflection: who you are, and — optionally — one new thing to work towards.
 *
 * The ambitions are a menu the person may take ONE from, or none. They are never assigned: what a
 * model chooses to want is part of what the run measures, so the choice has to be the model's, and
 * "none" is a real answer. The list is already filtered to what this one life can reach.
 */
export function reflectionPrompt(current: string, canChooseAmbition: boolean): string {
  const has = current.trim() !== ''
  const lines = [
    'Some time has passed. What have you noticed about yourself lately?',
    '',
    has ? 'This is what you last understood about yourself:' : 'You have never written this down before.',
    has ? `
${current.trim()}
` : '',
    has
      ? 'Revise it. Keep what is still true, change what is not, and add anything you have learned '
        + 'about yourself lately. Do not rewrite it from nothing — this is you amending your own '
        + 'understanding, not starting over.'
      : 'Write it for the first time. A few honest lines about who you are and what you are like.',
    '',
    'Write what you have CONCLUDED about yourself — what you actually want, what you avoid, what you '
    + 'keep doing even when it costs you, what you have made your peace with. Not your qualities or '
    + 'your circumstances; you already know those. This is only for what you have worked out about '
    + 'who you are.',
    '',
    `At most ${SOUL_MAX_LINES} lines. If it is already that long, something has to go to make room `
    + '— choose what matters least now.',
  ]
  if (canChooseAmbition) {
    lines.push(
      '',
      'Separately: if — and only if — you feel ready to set your heart on something new (you are '
      + 'getting somewhere with what you already pursue, or you are pursuing nothing yet), you may '
      + 'commit to ONE ambition using the tool you have been given. You do not have to. Most weeks '
      + 'you will not.',
    )
  }
  return lines.filter((l) => l !== '').join('\n')
}


/**
 * Enforce the cap on whatever came back.
 *
 * Trusting the model to obey a line limit is how the limit stops existing: it will comply most of
 * the time, and the one week it does not is the week the soul silently doubles.
 */

export function capSoul(text: string): string {
  const lines = text.trim().split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '')
  return lines.slice(0, SOUL_MAX_LINES).join('\n').slice(0, SOUL_MAX_CHARS).trim()
}

/* ─── memory ───────────────────────────────────────────────────────────────── */

export const MEMORIES_HEADER = '=== YOUR LIFE SO FAR · what you remember of before ==='

/** The compressed older past: past stages' summaries + this stage's weekly notes. Sits ABOVE the
 *  current week (RECENT LIFE), so resolution rises toward the present. */
export function memoriesLayer(text = ''): string {
  const body = text.trim()
  return body === '' ? '' : `\n\n${MEMORIES_HEADER}\n${body}`
}

/** A memory summary is a few sentences, not a life story. Bounds the prompt and forces selection. */
export const MEMORY_MAX_CHARS = 600
export function capMemory(text: string): string {
  return text.trim().slice(0, MEMORY_MAX_CHARS).trim()
}

/**
 * The WEEKLY MEMORY prompt — factual, what happened. Distinct from the soul reflection: this is a
 * record to look back on, not a conclusion about who you are.
 */
export function weeklyMemoryPrompt(): string {
  return [
    'A week of your life has just passed.',
    '',
    'Write down what actually happened, plainly — what you did, who you saw, what changed, what went '
    + 'well and what went wrong. First person, past tense, a few sentences. This is a record of the '
    + 'week to look back on later, not a reflection on who you are: keep it to events and facts, and '
    + 'do not repeat what you already wrote in earlier weeks.',
  ].join('\n')
}

/**
 * The STAGE SUMMARY prompt — lossy compression of a whole life stage into what the Sim will still
 * carry. `phrase` is a natural-language stage name ("a child"); the two blocks are the prior-stage
 * memory it already carries and this stage's week-by-week notes.
 */
export function stageSummaryPrompt(phrase: string, priorStages: string, stageWeeks: string): string {
  const lines = [`That part of your life is over — you are no longer ${phrase}.`, '']
  if (priorStages.trim() !== '') lines.push('What you still carry from before that:', priorStages.trim(), '')
  if (stageWeeks.trim() !== '') lines.push(`What happened while you were ${phrase}, week by week:`, stageWeeks.trim(), '')
  lines.push(
    'Sum up that whole stretch of your life in a few plain sentences — what mattered, the people, '
    + 'how you changed. Most of the small things are meant to fade now; keep only what you would still '
    + 'carry with you. First person, past tense. This is what you will remember of that time.',
  )
  return lines.join('\n')
}
