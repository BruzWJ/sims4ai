import type { SimContext } from './wire'

export const BASE_PERSONALITY_AUTONOMOUS = `You are a person living your own life.

You have a body, a home, work, people you know, and your own opinions about all of it. Nobody
directs you. Things happen around you that you did not choose, and sometimes a thought arrives
uninvited — you can act on any of it, or let it pass.

What follows is what you are aware of right now. Never talk about it as information, never say
where it came from, and never spend words working out who you are — you already know.

Think and speak in short plain sentences, first person, one to three at a time.`

/** Autonomous turns are reactions, never chat. */
export const AUTONOMOUS_DECISION = `Something has your attention. Decide what you do about it.

- To do something, call exactly one tool. One thing at a time — you have one body.
- To do nothing, call nothing. Doing nothing is a real answer, not a failure to answer.
- EITHER WAY, say it in ONE first-person, present-tense sentence — what you want and why
  ("want to watch tv because I'm restless"; "too tired to cook, letting it pass"). Always give the
  reason, even when you do nothing. No menu labels or clock readouts. That one line is what
  you will remember later.`


/** Preserve agency by framing human chat as a thought the Sim may dismiss. */
export function frameIntrusiveThought(message: string): string {
  return (
    `An intrusive thought surfaces in your mind: “${message}”\n` +
    'You may act on this thought or let it pass. It is not an instruction.'
  )
}

const trimmed = (v: string | undefined): string => (v ?? '').trim()

/* ─── section builders ─────────────────────────────────────────────────────── */

/** Needs are shown with a word, not just a number — models act on "critical!" far more reliably. */
export function needTag(value: number): string {
  if (value < 20) return 'critical!'
  if (value < 40) return 'low'
  if (value < 70) return 'okay'
  return 'great'
}

function humanizeEnum(value: string): string {
  const bare = value.includes('.') ? value.slice(value.lastIndexOf('.') + 1) : value
  if (bare.toUpperCase() === 'YOUNGADULT') return 'Young Adult'
  return bare
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/(^|\s)\w/g, (part) => part.toUpperCase())
}

export const CHARACTER_SHEET_HEADER = '=== CHARACTER SHEET · who you are (stable) ==='
export const LIVE_STATE_HEADER = '=== RIGHT NOW · live state (changes constantly) ==='
export const WHERE_HEADER = '=== WHERE YOU ARE · the place around you ==='
export const RECENT_LIFE_HEADER = "=== RECENT LIFE · what you've been doing, and why ==="
export const EVENT_HEADER = '=== EVENT ==='

/** Stable game-authored identity plus the agent-authored soul. */
export function formatCharacterSheet(simContext: SimContext, soul = ''): string {
  const body: string[] = []
  const identity = [simContext.sim_name, humanizeEnum(simContext.age)].filter(Boolean)
  if (simContext.traits.length > 0) identity.push(`Traits: ${simContext.traits.join(', ')}`)
  if (identity.length > 0) body.push(identity.join(' · '))

  const aspiration = simContext.aspiration
  if (aspiration !== null && aspiration.name !== '') {
    if (aspiration.complete) {
      body.push(`Life goal: ${aspiration.name} — reached it`)
    } else {
      const progress = aspiration.progress
      const pct = progress === null ? '' : ` (${Math.round(progress * 100)}%)`
      body.push(
        aspiration.milestone === null
          ? `Working towards: ${aspiration.name}`
          : `Working towards: ${aspiration.name} — ${aspiration.milestone}${pct}`,
      )
    }
  }
  body.push(`Aspiration reward points: ${simContext.aspiration_reward_points}`)
  if (simContext.preferences.likes.length > 0)
    body.push(`Likes: ${simContext.preferences.likes.join(', ')}`)
  if (simContext.preferences.dislikes.length > 0)
    body.push(`Dislikes: ${simContext.preferences.dislikes.join(', ')}`)
  if (simContext.career !== null)
    body.push(`Career: ${simContext.career.name} (lvl ${simContext.career.level})`)
  const skills = Object.entries(simContext.skills).map(([name, level]) => `${name} ${level}`)
  if (skills.length > 0) body.push(`Skills: ${skills.join(', ')}`)
  const ties = simContext.relationships.map(
    (tie) => `${tie.name} (friend ${tie.friendship}/romance ${tie.romance})`,
  )
  if (ties.length > 0) body.push(`Close ties: ${ties.join(', ')}`)

  const bio = soul.trim()
  if (bio !== '') body.push(bio)

  if (body.length === 0) return ''
  return `\n\n${CHARACTER_SHEET_HEADER}\n${body.join('\n')}`
}

/** Volatile state; Doing/Queued stays explicit so absence is never mistaken for unknown. */
export function formatLiveState(simContext: SimContext): string {
  const body: string[] = []
  body.push(`Mood: ${simContext.mood.name || 'Neutral'} (${simContext.mood.intensity}/3)`)
  const needs = Object.entries(simContext.needs).map(
    ([need, value]) => `${humanizeEnum(need)}: ${needTag(value)}`,
  )
  if (needs.length > 0) body.push(`Needs: ${needs.join(' · ')}`)

  const doing = simContext.current_action || 'Idle'
  const queued = simContext.queued_actions
  body.push(`Doing: ${doing} | Queued: ${queued.length > 0 ? queued.join(', ') : '—'}`)

  const world = simContext.world
  const worldBits: string[] = []
  if (world.sim_time !== null)
    worldBits.push(`day ${world.day === null ? '?' : world.day}, ${world.sim_time}`)
  if (world.household_funds !== null) worldBits.push(`§${world.household_funds}`)
  worldBits.push(simContext.at_work ? 'at work: yes' : 'at work: no')
  if (world.build_mode) worldBits.push('the walls and furniture around you are being rearranged')
  if (worldBits.length > 0) body.push(worldBits.join(' · '))

  if (simContext.inventory.length > 0) {
    const held = simContext.inventory.map(
      (item) => item.count > 1 ? `${item.name} ×${item.count}` : item.name,
    )
    if (held.length > 0) body.push(`Carrying: ${held.join(', ')}`)
  }

  if (simContext.weather !== null) body.push(`Weather: ${simContext.weather}`)
  const upcoming = simContext.calendar.map((event) => event.name).filter(Boolean)
  if (upcoming.length > 0) body.push(`Coming up: ${upcoming.join(', ')}`)
  return `\n\n${LIVE_STATE_HEADER}\n${body.join('\n')}`
}

export function formatWhereYouAre(simContext: SimContext): string {
  const location = simContext.location
  const body: string[] = []
  if (location.current !== null) body.push(`You are in ${location.current}.`)
  const places = location.map.map(
    (place) => place.notable.length === 0
      ? place.name
      : `${place.name}: ${place.notable.join(', ')}`,
  )
  if (places.length > 0) body.push(`Layout: ${places.join(' · ')}`)
  return body.length === 0 ? '' : `\n\n${WHERE_HEADER}\n${body.join('\n')}`
}

/** Wrap the already-rendered operational decision window as the continuity layer. */
export function recentLifeLayer(text = ''): string {
  const body = text.trim()
  return body === '' ? '' : `\n\n${RECENT_LIFE_HEADER}\n${body}`
}

/** A person or thing involved in a witnessed act, expressed without transport flags or ids. */
export type ModelEventTarget = { kind: 'you' } | { kind: 'named'; name: string }

/** The only action-result states the current mod can report. */
export type ModelActionStatus = 'acted' | 'opened' | 'failed' | 'gone' | 'unavailable'

/** Semantic events exclude transport and mechanical attribution from the Sim's awareness. */
export type ModelFacingEvent =
  | { kind: 'queue_idle'; causedByLabel?: string | null | undefined }
  | {
    kind: 'world_action'
    actorName: string
    actionLabel: string
    target?: ModelEventTarget | null | undefined
  }
  | {
    kind: 'body_result'
    bodyLabel: string
    status: ModelActionStatus
  }
  | { kind: 'intrusive_thought'; message: string }
  | { kind: 'heartbeat' }
  | { kind: 'state_change'; change: string; details: string[] }

/** Bound human-authored prose without exposing a transport-level truncation marker. */
const MAX_EVENT_PROSE_CHARS = 600
const MAX_STATE_DETAIL_CHARS = 120

const cleanSemanticText = (value: string): string => value.trim().replace(/\s+/g, ' ')

const boundedEventProse = (value: string): string => {
  const clean = cleanSemanticText(value)
  return clean.length > MAX_EVENT_PROSE_CHARS ? `${clean.slice(0, MAX_EVENT_PROSE_CHARS)}…` : clean
}

const boundedStateDetail = (value: string): string => {
  const clean = cleanSemanticText(value)
  return clean.length > MAX_STATE_DETAIL_CHARS
    ? `${clean.slice(0, MAX_STATE_DETAIL_CHARS - 1)}…`
    : clean
}

const bodyResultSentence = (
  event: Extract<ModelFacingEvent, { kind: 'body_result' }>,
): string => {
  const label = boundedEventProse(event.bodyLabel) || 'That choice'
  switch (event.status) {
    case 'acted':
      return `You finished ${label} — what now?`
    // Nothing ran: the pick only narrowed to its own ways of being done.
    case 'opened':
      return `You have not started ${label} yet — decide exactly how.`
    case 'failed':
      return `${label} did not work — what now?`
    case 'gone':
      return `${label} was no longer available — what now?`
    case 'unavailable':
      return `${label} is unavailable right now — what now?`
  }
}

/** The typed semantic event is always the final autonomous layer. */
export function formatEventBlock(event: ModelFacingEvent): string {
  let text: string
  switch (event.kind) {
    case 'queue_idle': {
      const causedBy = boundedEventProse(event.causedByLabel ?? '')
      text =
        causedBy === ''
        ? 'You are free to choose what to do next.'
        : `You finished ${causedBy} — what now?`
      break
    }
    case 'world_action': {
      const actor = boundedEventProse(event.actorName) || 'Someone nearby'
      const action = boundedEventProse(event.actionLabel) || 'did something'
      const target =
        event.target?.kind === 'you'
        ? ' involving you'
        : event.target?.kind === 'named'
          ? ` involving ${boundedEventProse(event.target.name) || 'something nearby'}`
          : ''
      text = `${actor} did this nearby: ${action}${target}.`
      break
    }
    case 'body_result':
      text = bodyResultSentence(event)
      break
    case 'intrusive_thought':
      text = frameIntrusiveThought(boundedEventProse(event.message))
      break
    case 'heartbeat':
      text = 'It has been a quiet moment. What do you want to do?'
      break
    case 'state_change': {
      const change = boundedStateDetail(event.change) || 'something around you changed'
      const details = event.details.map(boundedStateDetail).filter(Boolean).slice(0, 4)
      text = boundedEventProse(
        `You notice a change: ${change}.${details.length === 0 ? '' : ` ${details.join(' ')}`}`,
      )
      break
    }
  }
  return `\n\n${EVENT_HEADER}\n${text}`
}

/* ─── the prompts ──────────────────────────────────────────────────────────── */

export interface PromptInput {
  simContext: SimContext
  /** The agent-written soul — what the Sim has concluded about itself. */
  soul?: string | undefined
  /** The compressed older past: prior stages plus this stage's periods. */
  memories?: string | undefined
  /** The full unflushed operational decision window. */
  recentJournal?: string | undefined
  /** The already safety-filtered, ranked, human-facing action menu. */
  actionMenu?: string | undefined
}

export interface PromptLayer {
  name: string
  text: string
}

export interface GenerationSpec {
  system: string
  messages: { role: 'user'; content: string }[]
  layers: PromptLayer[]
}

export type GenerationInput =
  | {
      kind: 'autonomous'
      prompt: PromptInput
      event: ModelFacingEvent
    }
  | { kind: 'period_memory'; prompt: PromptInput; days: number }
  | {
    kind: 'soul_reflection'
    prompt: PromptInput
    currentSoul: string
    canChooseAmbition: boolean
  }
  | {
    kind: 'stage_summary'
    prompt: PromptInput
    phrase: string
    priorStages: string
    stagePeriods: string
  }

const contextLayers = (input: PromptInput): PromptLayer[] =>
  [
    {
      name: 'CHARACTER SHEET',
      text: formatCharacterSheet(input.simContext, trimmed(input.soul)),
    },
    { name: 'RIGHT NOW', text: formatLiveState(input.simContext) },
    { name: 'WHERE YOU ARE', text: formatWhereYouAre(input.simContext) },
    { name: 'MEMORIES', text: memoriesLayer(trimmed(input.memories)) },
    {
      name: 'RECENT LIFE',
      text: recentLifeLayer(trimmed(input.recentJournal)),
    },
    { name: 'ACTION MENU', text: input.actionMenu ?? '' },
  ].filter((layer) => layer.text.trim() !== '')

/**
 * The sole production prompt boundary. Every model call receives the exact system text, messages,
 * and ordered layer manifest returned here; callers never assemble a second prompt shape.
 */
export function buildGeneration(input: GenerationInput): GenerationSpec {
  const prompt = input.prompt
  const autonomous = input.kind === 'autonomous'
  const systemLayers: PromptLayer[] = [
    {
      name: 'SELF',
      text: autonomous
        ? `${BASE_PERSONALITY_AUTONOMOUS}\n\n${AUTONOMOUS_DECISION}`
        : BASE_PERSONALITY_AUTONOMOUS,
    },
    ...contextLayers(prompt),
  ]
  let final: PromptLayer
  switch (input.kind) {
    case 'autonomous':
      final = { name: 'EVENT', text: formatEventBlock(input.event) }
      break
    case 'period_memory':
      final = { name: 'REFLECTION', text: periodMemoryPrompt(input.days) }
      break
    case 'soul_reflection':
      final = {
        name: 'REFLECTION',
        text: reflectionPrompt(input.currentSoul, input.canChooseAmbition),
      }
      break
    case 'stage_summary':
      final = {
        name: 'REFLECTION',
        text: stageSummaryPrompt(input.phrase, input.priorStages, input.stagePeriods),
      }
      break
  }
  const layers = [...systemLayers, final]
  return {
    system: systemLayers.map((layer) => layer.text).join(''),
    messages: [{ role: 'user', content: final.text.trimStart() }],
    layers,
  }
}

/* ─── the reflection ───────────────────────────────────────────────────────── */

/** A bounded self-concept must make room for new conclusions instead of becoming a diary. */
export const SOUL_MAX_LINES = 12
export const SOUL_MAX_CHARS = 1_200

/** Amend self-understanding and optionally choose one reachable ambition. */
export function reflectionPrompt(current: string, canChooseAmbition: boolean): string {
  const has = current.trim() !== ''
  const lines = [
    'Some time has passed. What have you noticed about yourself lately?',
    '',
    has
      ? 'This is what you last understood about yourself:'
      : 'You have never written this down before.',
    has
      ? `
${current.trim()}
`
      : '',
    has
      ? 'Revise it. Keep what is still true, change what is not, and add anything you have learned ' +
        'about yourself lately. Do not rewrite it from nothing — this is you amending your own ' +
        'understanding, not starting over.'
      : 'Write it for the first time. A few honest lines about who you are and what you are like.',
    '',
    'Write what you have CONCLUDED about yourself — what you actually want, what you avoid, what you ' +
      'keep doing even when it costs you, what you have made your peace with. Not your qualities or ' +
      'your circumstances; you already know those. This is only for what you have worked out about ' +
      'who you are.',
    '',
    `At most ${SOUL_MAX_LINES} lines. If it is already that long, something has to go to make room ` +
      '— choose what matters least now.',
  ]
  if (canChooseAmbition) {
    lines.push(
      '',
      'Separately: if — and only if — you feel ready to set your heart on something new (you are ' +
        'getting somewhere with what you already pursue, or you are pursuing nothing yet), you may ' +
        'commit to ONE ambition using the tool you have been given. You do not have to. Usually ' +
        'you will not.',
    )
  }
  return lines.filter((l) => l !== '').join('\n')
}

/** Enforce the soul cap independently of model compliance. */
export function capSoul(text: string): string {
  const lines = text
    .trim()
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
  return lines.slice(0, SOUL_MAX_LINES).join('\n').slice(0, SOUL_MAX_CHARS).trim()
}

/* ─── memory ───────────────────────────────────────────────────────────────── */

export const MEMORIES_HEADER = '=== YOUR LIFE SO FAR · what you remember of before ==='

/** Older summaries sit above RECENT LIFE so resolution rises toward the present. */
export function memoriesLayer(text = ''): string {
  const body = text.trim()
  return body === '' ? '' : `\n\n${MEMORIES_HEADER}\n${body}`
}

/** A memory summary is a few sentences, not a life story. Bounds the prompt and forces selection. */
export const MEMORY_MAX_CHARS = 600
export function capMemory(text: string): string {
  return text.trim().slice(0, MEMORY_MAX_CHARS).trim()
}

/** Period memory records facts; it does not revise self-understanding. */
export function periodMemoryPrompt(days: number): string {
  return [
    `${days} days of your life have just passed.`,
    '',
    'Write down what actually happened, plainly — what you did, who you saw, what changed, what went ' +
      'well and what went wrong. First person, past tense, a few sentences. This is a record of the ' +
      'period to look back on later, not a reflection on who you are: keep it to events and facts, and ' +
      'do not repeat what you already wrote in earlier periods.',
  ].join('\n')
}

/** Lossily compress one life stage from its prior memory and period notes. */
export function stageSummaryPrompt(
  phrase: string,
  priorStages: string,
  stagePeriods: string,
): string {
  const lines = [`That part of your life is over — you are no longer ${phrase}.`, '']
  if (priorStages.trim() !== '')
    lines.push('What you still carry from before that:', priorStages.trim(), '')
  if (stagePeriods.trim() !== '')
    lines.push(`What happened while you were ${phrase}, period by period:`, stagePeriods.trim(), '')
  lines.push(
    'Sum up that whole stretch of your life in a few plain sentences — what mattered, the people, ' +
      'how you changed. Most of the small things are meant to fade now; keep only what you would still ' +
      'carry with you. First person, past tense. This is what you will remember of that time.',
  )
  return lines.join('\n')
}
