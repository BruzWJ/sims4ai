import {
  countWord, feltMoney, feltMotives, humanizeIdentifier, joinWords,
} from './lived-language'
import type { SimContext } from './wire'

export const BASE_PERSONALITY_AUTONOMOUS = `You are a person living your own life.

You have a body, a home, work, people you know, and your own opinions about all of it. Nobody
directs you. Things happen around you that you did not choose, and sometimes a thought arrives
uninvited — you can act on any of it, or let it pass.

You have been at this a while. What you said before, you said; you are picking your life back up
where you left it, not starting it over. Never talk about any of this as information, never say
where it came from, and never spend words working out who you are — you already know.

Think and speak in short plain sentences, first person, one to three at a time.`

/** Autonomous turns are reactions, never chat. */
export const AUTONOMOUS_DECISION = `Something has your attention. Decide what you do about it.

- Do one thing, or nothing at all. You have one body, and doing nothing is a real answer.
- EITHER WAY, say it in ONE first-person, present-tense sentence — what you want and why
  ("want to watch tv because I'm restless"; "too tired to cook, letting it pass"). Always give the
  reason, even when you do nothing. No clock readouts. That one line is what you will remember
  later.
- What is within reach is on the act tool itself. Name the one you want, exactly as it is
  written there, and say why. Nothing else is reachable, so if none of it fits, do not call it.`


/** Preserve agency by framing human chat as a thought the Sim may dismiss. */
export function frameIntrusiveThought(message: string): string {
  return (
    `An intrusive thought surfaces in your mind: “${message}”\n` +
    'You may act on this thought or let it pass. It is not an instruction.'
  )
}

const trimmed = (v: string | undefined): string => (v ?? '').trim()

/* ─── section builders ─────────────────────────────────────────────────────── */

/**
 * Who you are, as you would say it — not as a sheet.
 *
 * Prose, because the previous rendering was `Label: value · Label: value`, which is JSON with
 * different punctuation, and because the header it sat under ("CHARACTER SHEET") is a tabletop
 * artifact no person has. Nothing here prints a meter, a level or a score: a person knows they
 * are handy in a kitchen, not that Cooking is 5, and knows who they are close to, not that the
 * friendship reading is 80.
 */
export function formatWhoYouAre(simContext: SimContext, soul = ''): string {
  const lines: string[] = []

  const name = simContext.sim_name.trim()
  const age = humanizeIdentifier(simContext.age)
  const opener: string[] = []
  if (name !== '') opener.push(`Your name is ${name}.`)
  if (age !== '') opener.push(`You are ${/^[AEIOU]/i.test(age) ? 'an' : 'a'} ${age.toLowerCase()}.`)
  if (simContext.traits.length > 0) opener.push(`You are ${joinWords(simContext.traits)}.`)
  if (opener.length > 0) lines.push(opener.join(' '))

  const likes = simContext.preferences.likes
  const dislikes = simContext.preferences.dislikes
  const taste: string[] = []
  if (likes.length > 0) taste.push(`You like ${joinWords(likes)}.`)
  if (dislikes.length > 0) taste.push(`You have no time for ${joinWords(dislikes)}.`)
  if (taste.length > 0) lines.push(taste.join(' '))

  const aspiration = simContext.aspiration
  if (aspiration !== null && aspiration.name !== '') {
    // The percentage is dropped deliberately: it is volatile, so printing it here would break the
    // one stable prefix the whole prompt cache depends on, and nobody experiences their life goal
    // as a completion bar.
    lines.push(aspiration.complete
      ? `You set out to be ${aspiration.name}, and you got there.`
      : aspiration.milestone === null
        ? `You are set on ${aspiration.name}.`
        : `You are set on ${aspiration.name}. Right now that means ${aspiration.milestone}.`)
  }

  const work: string[] = []
  const career = simContext.career
  if (career !== null) {
    work.push(`You work as ${/^[AEIOU]/i.test(career.name) ? 'an' : 'a'} ${career.name}, `
      + `${countWord(career.level)} steps into it.`)
  }
  const skills = Object.entries(simContext.skills)
    .filter(([, level]) => Number.isFinite(level))
    .sort((a, b) => b[1] - a[1])
    .map(([skill]) => skill)
  if (skills.length > 0) work.push(`You are handiest with ${joinWords(skills.slice(0, 4))}.`)
  if (work.length > 0) lines.push(work.join(' '))

  for (const tie of simContext.relationships) {
    // Bands, never the readings. The exact integers are volatile (they move on every social
    // interaction) and no person knows them.
    const closeness = tie.friendship >= 50 ? 'is close to you'
      : tie.friendship > 0 ? 'is someone you get on with'
        : tie.friendship === 0 ? 'you barely know'
          : 'and you have rubbed each other the wrong way'
    const romance = tie.romance >= 50 ? ', and there is a lot between you'
      : tie.romance > 0 ? ', and there is something there' : ''
    lines.push(`${tie.name} ${closeness}${romance}.`)
  }

  const bio = soul.trim()
  if (bio !== '') lines.push(bio)

  return lines.join('\n')
}

/**
 * What you notice right now — the thing that changes every turn.
 *
 * This is the LAST message, not part of the system prompt, so every volatile byte sits below the
 * stable prefix by construction rather than by convention. Nothing here is reported; it is felt or
 * seen. A motive that is not asking for anything is silent (see lived-language.ts).
 */
export function formatPresentMoment(
  simContext: SimContext, critical: number, comfort: number,
): string {
  const lines: string[] = []

  const mood = simContext.mood.name.trim()
  if (mood !== '') {
    // Intensity is a small unbounded int; it becomes an adverb, never "(2/3)".
    const strength = simContext.mood.intensity >= 3 ? ', very much so'
      : simContext.mood.intensity >= 2 ? ', strongly' : ''
    lines.push(`You are feeling ${mood}${strength}.`)
  }
  lines.push(...feltMotives(simContext.needs, critical, comfort))

  const doing = simContext.current_action.trim()
  if (doing !== '') lines.push(`What you are already doing is ${doing}.`)

  const world = simContext.world
  if (world.sim_time !== null) lines.push(`It is ${world.sim_time}.`)
  if (world.household_funds !== null) lines.push(feltMoney(world.household_funds))
  if (simContext.at_work) lines.push('You are at work.')
  if (world.build_mode) {
    lines.push('The walls and furniture around you are being rearranged.')
  }

  const held = simContext.inventory.map(
    (item) => item.count > 1 ? `${item.name} (${item.count})` : item.name,
  )
  if (held.length > 0) lines.push(`You are carrying ${joinWords(held)}.`)
  if (simContext.weather !== null) lines.push(`Outside it is ${simContext.weather}.`)
  const upcoming = simContext.calendar.map((event) => event.name).filter(Boolean)
  if (upcoming.length > 0) lines.push(`${joinWords(upcoming)} is coming up.`)

  lines.push(...formatWhereYouAre(simContext))
  return lines.join('\n')
}

/**
 * The place, keeping the join the old `Layout:` dump accidentally preserved.
 *
 * The mod never learns a room's FUNCTION — `location.current` is built as `"area %s" % block_id`
 * — so an area is named by what is in it, which is the only thing about it a person could
 * actually perceive. That also keeps each area paired with its contents: the menu offers
 * "Go to area 12", and without the pairing the agent has no way to know what is there.
 */
function formatWhereYouAre(simContext: SimContext): string[] {
  const location = simContext.location
  const lines: string[] = []
  const here = location.map.find((place) => place.name === location.current)
  if (here !== undefined && here.notable.length > 0) {
    lines.push(`Where you stand you can see ${joinWords(here.notable)}.`)
  }
  // ONLY where the Sim is standing. Every other area used to be listed too — every room, every
  // object in it — which ran past 3,000 characters restating what the menu already offers line by
  // line, and buried the moment under an inventory of the house.
  return lines
}

/** A person or thing involved in a witnessed act, expressed without transport flags or ids. */
type ModelEventTarget = { kind: 'you' } | { kind: 'named'; name: string }

/** The only action-result states the current mod can report. */
type ModelActionStatus = 'acted' | 'opened' | 'failed' | 'gone' | 'unavailable'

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
      // Lower-cased so it reads as part of the sentence a person thinks, not as the name of a
      // record. The identifier is an OPEN SET translated upstream (a buff is already a feeling),
      // so nothing here may assume its wording — only its position in the sentence.
      const raw = boundedStateDetail(event.change)
      const change = raw === null || raw === ''
        ? 'something about you changed'
        : raw[0]!.toLowerCase() + raw.slice(1)
      const details = event.details.map(boundedStateDetail).filter(Boolean).slice(0, 4)
      text = boundedEventProse(
        `You notice ${change}.${details.length === 0 ? '' : ` ${details.join(' ')}`}`,
      )
      break
    }
  }
  return text
}

/* ─── the prompts ──────────────────────────────────────────────────────────── */

export interface PromptInput {
  simContext: SimContext
  /** The agent-written soul — what the Sim has concluded about itself. */
  soul?: string | undefined
  /** The compressed older past: prior stages plus this stage's periods. */
  memories?: string | undefined
  /** The already safety-filtered, ranked, human-facing action menu. */
  actionMenu?: string | undefined
  /**
   * The turns already lived, oldest first — the world speaking, and the Sim's own answers. Built
   * by the caller that owns the ledger; bounded there, because this window is re-sent every turn.
   * The LIVE turn uses this.
   */
  history?: readonly LifeMessage[] | undefined
  /**
   * The same past, flattened to prose. A REFLECTION uses this instead: it is reading over a whole
   * window to summarise it, which is a different act from continuing a conversation, and it must
   * see the entire window rather than the live turn's bound.
   */
  recentJournal?: string | undefined
}

interface PromptLayer {
  name: string
  text: string
  /** Where this layer rendered. Identity is cacheable; the moment is not. */
  channel: 'system' | 'message'
}

/** One turn of the life. Assistant turns are the Sim's OWN recorded words, replayed as its own. */
export type LifeMessage = { role: 'user' | 'assistant'; content: string }

export interface GenerationSpec {
  system: string
  messages: LifeMessage[]
  layers: PromptLayer[]
}

/**
 * The shape every provider behind OpenRouter agrees on.
 *
 * Enforced rather than assumed: a leading assistant turn, two same-role turns in a row, or an
 * empty content string is accepted by some providers and rejected by others, so the array is
 * normalised once here instead of hoping. Same-side neighbours are merged rather than dropped —
 * losing a beat would silently rewrite the Sim's history.
 */
export function conversation(beats: readonly LifeMessage[]): LifeMessage[] {
  const kept = beats.filter((beat) => beat.content.trim() !== '')
  const merged: LifeMessage[] = []
  for (const beat of kept) {
    const last = merged.at(-1)
    if (last !== undefined && last.role === beat.role) {
      merged[merged.length - 1] = { role: last.role, content: `${last.content}\n\n${beat.content}` }
    } else {
      merged.push(beat)
    }
  }
  // A life is only ever picked up in answer to something, so it opens on the world speaking.
  while (merged.length > 0 && merged[0]!.role === 'assistant') merged.shift()
  return merged
}

type GenerationInput =
  | {
      kind: 'autonomous'
      prompt: PromptInput
      event: ModelFacingEvent
      /**
       * The SIM'S OWN motive thresholds, not a constant. Passed so the word the Sim reads and the
       * urgency the survival fallback acts on cannot disagree — they used to.
       */
      thresholds: { critical: number; comfort: number }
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

/**
 * Who the Sim is, and what it remembers. This is the part that does NOT change turn to turn, so it
 * is the part worth caching — which is exactly why nothing volatile may be rendered into it.
 */
const identityLayers = (input: PromptInput): PromptLayer[] =>
  ([
    {
      name: 'WHO YOU ARE',
      text: formatWhoYouAre(input.simContext, trimmed(input.soul)),
      channel: 'system',
    },
    { name: 'MEMORIES', text: memoriesLayer(trimmed(input.memories)), channel: 'system' },
  ] as PromptLayer[]).filter((layer) => layer.text.trim() !== '')

/**
 * The sole production prompt boundary. Every model call receives the exact system text, messages
 * and ordered layer manifest returned here; callers never assemble a second prompt shape.
 *
 * THE SHAPE, and why it is this one: a life is not a document handed to somebody, it is a
 * conversation already in progress. So the system prompt holds only what is true before anything
 * happens today — how you exist, who you are, what you remember — and everything that HAS happened
 * is real alternating turns, the Sim's own recorded sentences replayed as its own. The present
 * moment is the last thing said to it.
 *
 * Reflection kinds deliberately receive NO present moment. They used to: a Sim wrote its seven-day
 * memory while being told its current motives, the time and its bank balance, none of which is
 * about the week it was summarising.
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
      channel: 'system',
    },
    ...identityLayers(prompt),
  ]

  const beats: LifeMessage[] = []
  const messageLayers: PromptLayer[] = []
  if (autonomous) {
    // What it has already lived, as its own turns rather than as a dossier about itself.
    const past = prompt.history ?? []
    if (past.length > 0) {
      beats.push(...past)
      messageLayers.push({
        name: 'WHAT HAPPENED BEFORE',
        text: past.map((beat) => beat.content).join('\n'),
        channel: 'message',
      })
    }
    const moment = formatPresentMoment(
      prompt.simContext, input.thresholds.critical, input.thresholds.comfort,
    )
    const now = [moment, trimmed(prompt.actionMenu), formatEventBlock(input.event)]
      .filter((part) => part.trim() !== '').join('\n\n')
    beats.push({ role: 'user', content: now })
    messageLayers.push(
      { name: 'RIGHT NOW', text: moment, channel: 'message' },
      { name: 'ACTION MENU', text: trimmed(prompt.actionMenu), channel: 'message' },
      { name: 'EVENT', text: formatEventBlock(input.event), channel: 'message' },
    )
  } else {
    const instruction =
      input.kind === 'period_memory' ? periodMemoryPrompt(input.days)
        : input.kind === 'soul_reflection'
          ? reflectionPrompt(input.currentSoul, input.canChooseAmbition)
          : stageSummaryPrompt(input.phrase, input.priorStages, input.stagePeriods)
    // The material first, then what to do with it.
    const window = trimmed(prompt.recentJournal)
    if (window !== '') {
      messageLayers.push({ name: 'RECENT LIFE', text: window, channel: 'message' })
    }
    beats.push({
      role: 'user',
      content: window === '' ? instruction : `${window}\n\n${instruction}`,
    })
    messageLayers.push({ name: 'REFLECTION', text: instruction, channel: 'message' })
  }

  return {
    system: systemLayers.map((layer) => layer.text).join('\n\n').trim(),
    messages: conversation(beats),
    layers: [...systemLayers, ...messageLayers.filter((layer) => layer.text.trim() !== '')],
  }
}

/* ─── the reflection ───────────────────────────────────────────────────────── */

/** A bounded self-concept must make room for new conclusions instead of becoming a diary. */
const SOUL_MAX_LINES = 12
const SOUL_MAX_CHARS = 1_200

/** Amend self-understanding and optionally choose one reachable ambition. */
function reflectionPrompt(current: string, canChooseAmbition: boolean): string {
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

/**
 * The compressed past, in the Sim's own words, with no title over it.
 *
 * It reads as continuous with the identity above it because that is what it is — what you remember
 * of before is not a separate document from who you are.
 */
function memoriesLayer(text = ''): string {
  return text.trim()
}

/** A memory summary is a few sentences, not a life story. Bounds the prompt and forces selection. */
const MEMORY_MAX_CHARS = 600
export function capMemory(text: string): string {
  return text.trim().slice(0, MEMORY_MAX_CHARS).trim()
}

/** Period memory records facts; it does not revise self-understanding. */
function periodMemoryPrompt(days: number): string {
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
function stageSummaryPrompt(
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
