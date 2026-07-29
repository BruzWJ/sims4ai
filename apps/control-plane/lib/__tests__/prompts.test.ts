/**
 * The prompt boundary: a life in progress, not a character brief.
 *
 * Two things are pinned here that were not before, because their absence let a real failure ship
 * looking green:
 *
 *  1. THE CONVERSATION SHAPE. Everything used to be concatenated into one `system` string with a
 *     single user message, and the Sim's OWN past sentences were pasted back into that system text
 *     as a dossier about itself. Identity now lives in `system`; what has happened lives in
 *     alternating turns; the moment is the last thing said.
 *  2. THE VOCABULARY. The old forbidden list guarded 'game', 'the sims', 'plumbbob' and passed —
 *     while the prompt printed CHARACTER SHEET, "Aspiration reward points", "(lvl 4)",
 *     "Mood: Focused (2/3)", "friend 80/romance 60", "Queued:" and the Simoleon glyph. Guarding
 *     the obvious words while the mechanics leaked is worse than not guarding at all, because it
 *     reads as coverage.
 */
import { describe, expect, it } from 'vitest'

import { actionDescriptor } from '../action-descriptor'
import { buildActTool } from '../actions'
import {
  AUTONOMOUS_DECISION,
  BASE_PERSONALITY_AUTONOMOUS,
  buildGeneration,
  conversation,
  formatEventBlock,
  formatPresentMoment,
  formatWhoYouAre,
  frameIntrusiveThought,
  type GenerationSpec,
  type PromptInput,
} from '../prompts'
import type { SimContext } from '../wire'
import { EAT, SIM_CONTEXT } from './game-event.fixture'

const context: SimContext = {
  ...structuredClone(SIM_CONTEXT),
  sim_name: 'Bella Goth',
  age: 'Adult',
  traits: ['Ambitious', 'Bookworm'],
  career: { name: 'Astronaut', level: 4 },
  skills: { Cooking: 5, Logic: 3 },
  relationships: [{ name: 'Mortimer', friendship: 80, romance: 60 }],
  mood: { name: 'Focused', intensity: 2 },
  needs: { hunger: 18, energy: 90 },
  current_action: 'Reading',
  queued_actions: ['Shower'],
  at_work: false,
  world: { ...SIM_CONTEXT.world, sim_time: '09:15', day: 3, household_funds: 1800 },
  // The production shape: the mod builds these as `"area %s" % block_id`, never room names.
  location: { current: 'area 12', map: [{ name: 'area 12', notable: ['Fridge', 'Table'] }] },
}
const current = (over: Partial<SimContext> = {}): SimContext =>
  ({ ...structuredClone(context), ...over })
const currentWorld = (over: Partial<SimContext['world']>): SimContext =>
  current({ world: { ...context.world, ...over } })

const THRESHOLDS = { critical: 20, comfort: 55 }
const sheet = (over: Partial<SimContext> = {}): string => formatWhoYouAre(current(over))
const moment = (over: Partial<SimContext> = {}): string =>
  formatPresentMoment(current(over), THRESHOLDS.critical, THRESHOLDS.comfort)

const prompt: PromptInput = {
  simContext: context,
  soul: 'I value curiosity and old friends.',
  memories: 'I remember moving here.',
  actionMenu: '[a1] Eat Leftovers',
  history: [
    { role: 'user', content: 'You finished Take a Shower — what now?' },
    { role: 'assistant', content: 'Want to read; the house is finally quiet.' },
  ],
}

const textOf = (generation: GenerationSpec): string =>
  generation.system + generation.messages.map((message) => message.content).join('\n')

const autonomous = (input: PromptInput = prompt): GenerationSpec => buildGeneration({
  kind: 'autonomous',
  prompt: input,
  thresholds: THRESHOLDS,
  event: { kind: 'state_change', change: 'Something around you changed', details: [] },
})

describe('a life in progress, not a brief', () => {
  it('keeps who you are in system and what happened in turns', () => {
    const generation = autonomous()

    expect(generation.layers.filter((l) => l.channel === 'system').map((l) => l.name))
      .toEqual(['SELF', 'WHO YOU ARE', 'MEMORIES'])
    expect(generation.layers.filter((l) => l.channel === 'message').map((l) => l.name))
      .toEqual(['WHAT HAPPENED BEFORE', 'RIGHT NOW', 'ACTION MENU', 'EVENT'])

    // Nothing volatile may sit in the cacheable prefix.
    expect(generation.system).not.toContain('09:15')
    expect(generation.system).not.toContain('1,800')
    expect(generation.system).not.toContain('Hunger')
  })

  it("replays the Sim's own sentences as its own turns", () => {
    const generation = autonomous()

    expect(generation.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(generation.messages[1]).toEqual({
      role: 'assistant', content: 'Want to read; the house is finally quiet.',
    })
    // The past is NOT pasted into the standing self.
    expect(generation.system).not.toContain('the house is finally quiet')
  })

  it('puts the moment, what is in reach and the event in the last turn, in that order', () => {
    const last = autonomous().messages.at(-1)!
    expect(last.role).toBe('user')
    const order = ['Hunger', '[a1] Eat Leftovers', 'something around you changed']
      .map((needle) => last.content.indexOf(needle))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('opens on the world and ends on the world, whatever history it is handed', () => {
    // Providers behind OpenRouter disagree about a leading assistant turn; some hard-error.
    const leadingSelf = autonomous({
      ...prompt,
      history: [{ role: 'assistant', content: 'I was already talking.' }],
    })
    expect(leadingSelf.messages[0]?.role).toBe('user')
    expect(leadingSelf.messages.at(-1)?.role).toBe('user')
  })

  it('never emits an empty turn or two of the same voice in a row', () => {
    const shaped = conversation([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: '   ' },
      { role: 'assistant', content: 'mine' },
    ])
    expect(shaped).toEqual([
      { role: 'user', content: 'first\n\nsecond' },
      { role: 'assistant', content: 'mine' },
    ])
    for (const [i, m] of shaped.entries()) {
      expect(m.content.trim()).not.toBe('')
      expect(m.role).not.toBe(shaped[i - 1]?.role)
    }
  })

  it('gives a Sim with no history and nothing set a first turn it can answer', () => {
    const bare: SimContext = {
      ...structuredClone(SIM_CONTEXT),
      sim_name: '', age: '', traits: [], career: null, skills: {}, relationships: [],
      mood: { name: '', intensity: 0 }, needs: {}, current_action: '', queued_actions: [],
      location: { current: null, map: [] },
      world: { ...SIM_CONTEXT.world, sim_time: null, day: null, household_funds: null },
    }
    const generation = buildGeneration({
      kind: 'autonomous',
      prompt: { simContext: bare },
      thresholds: THRESHOLDS,
      event: { kind: 'heartbeat' },
    })
    expect(generation.messages).toHaveLength(1)
    expect(generation.messages[0]?.role).toBe('user')
    expect(generation.messages[0]?.content.trim()).not.toBe('')
    // No dangling header, no sentence with a hole in it.
    expect(textOf(generation)).not.toMatch(/===|\(unknown\)|\bnull\b|\bundefined\b/)
  })

  it('omits empty optional layers rather than emitting bare headers', () => {
    const generation = autonomous({ simContext: context })
    expect(generation.layers.some((l) => l.name === 'MEMORIES')).toBe(false)
    expect(generation.layers.some((l) => l.name === 'ACTION MENU')).toBe(false)
    expect(generation.layers.some((l) => l.name === 'WHAT HAPPENED BEFORE')).toBe(false)
  })

  it('never hands a reflection the present moment it is not reflecting on', () => {
    // A Sim wrote its seven-day memory while being told its current motives, the time and its
    // bank balance — none of which is about the week it was summarising.
    const variants = [
      buildGeneration({ kind: 'period_memory', prompt, days: 7 }),
      buildGeneration({
        kind: 'soul_reflection', prompt, currentSoul: 'I am patient.', canChooseAmbition: true,
      }),
      buildGeneration({
        kind: 'stage_summary', prompt, phrase: 'a child', priorStages: 'Home mattered.',
        stagePeriods: 'I made a friend.',
      }),
    ]
    for (const generation of variants) {
      expect(generation.layers.some((l) => l.name === 'RIGHT NOW')).toBe(false)
      expect(generation.layers.at(-1)?.name).toBe('REFLECTION')
      expect(generation.system).not.toContain(AUTONOMOUS_DECISION)
      expect(generation.messages).toHaveLength(1)
      expect(textOf(generation)).not.toContain('09:15')
      expect(textOf(generation)).not.toContain('Hunger')
    }
  })
})

describe('who you are, as you would say it', () => {
  it('reads as sentences, not as fields', () => {
    const text = sheet()
    expect(text).toContain('Your name is Bella Goth. You are an adult.')
    expect(text).toContain('You are Ambitious and Bookworm.')
    expect(text).toContain('You work as an Astronaut, four steps into it.')
    expect(text).toContain('Mortimer is close to you, and there is a lot between you.')
    expect(text).not.toMatch(/^\w[\w ]*: /m)          // no label: value line anywhere
  })

  it('never prints a level, a score or a meter', () => {
    expect(sheet()).not.toMatch(/\b(?:lvl|80|60)\b/)
  })

  it('says nothing at all rather than something empty', () => {
    expect(sheet({
      sim_name: '', age: '', traits: [], career: null, skills: {}, relationships: [],
      aspiration: null, preferences: { likes: [], dislikes: [] },
    })).toBe('')
  })
})

describe('the moment, as you notice it', () => {
  it('feels its body instead of reading its meters', () => {
    const text = moment()
    expect(text).toContain('You are feeling Focused, strongly.')
    expect(text).toContain('Hunger is loud enough that you cannot think past it.')
    expect(text).not.toContain('Energy')            // not asking for anything, so silent
    expect(text).not.toMatch(/\b(?:18|90)\b/)
  })

  it('knows roughly what it has, without the currency glyph', () => {
    expect(moment()).toContain('You have about 1,800 to your name.')
    expect(moment()).not.toContain('§')
    expect(formatPresentMoment(currentWorld({ household_funds: 0 }), 20, 55))
      .toContain('nothing left to spend')
  })

  it('keeps each area paired with what is in it', () => {
    // The menu offers "Go to area 12"; without the pairing the agent cannot know what is there.
    expect(moment()).toContain('Where you stand you can see Fridge and Table.')
  })

  it('never prints the weekday index as though it were a date', () => {
    // world.day is a 0..6 WEEKDAY index. Rendered as "day 3" it reads as the third day of a life,
    // wraps every seven days, and mis-orders the very window it labels.
    for (const day of [0, 3, 6, null]) {
      expect(formatPresentMoment(currentWorld({ day }), 20, 55)).not.toMatch(/\bday\b/i)
    }
  })

  it('drops the clock cleanly rather than emitting a hole', () => {
    expect(formatPresentMoment(currentWorld({ sim_time: null, day: 3 }), 20, 55))
      .not.toMatch(/day \?|It is \./)
  })
})

describe('semantic event projection', () => {
  it('frames queue idle and action results as consequences', () => {
    expect(formatEventBlock({ kind: 'queue_idle', causedByLabel: 'Take a Shower' }))
      .toContain('You finished Take a Shower — what now?')
    expect(formatEventBlock({
      kind: 'body_result', bodyLabel: 'Eat Leftovers', status: 'failed',
    })).toContain('Eat Leftovers did not work — what now?')
  })

  it('describes witnessed acts using only person-facing fields', () => {
    expect(formatEventBlock({
      kind: 'world_action', actorName: 'Mortimer Goth', actionLabel: 'Tell a Joke',
      target: { kind: 'you' },
    })).toContain('Mortimer Goth did this nearby: Tell a Joke involving you.')
  })

  it('carries no banner of its own — it is simply the last thing said', () => {
    const block = formatEventBlock({
      kind: 'state_change', change: 'Feeling began', details: ['Hunger: starving.'],
    })
    expect(block).toBe('You notice feeling began. Hunger: starving.')
    expect(block).not.toContain('===')
  })

  it('bounds intrusive thought prose without exposing truncation mechanics', () => {
    const huge = formatEventBlock({ kind: 'intrusive_thought', message: 'x'.repeat(50_000) })
    expect(huge.length).toBeLessThan(850)
    expect(huge).toContain('…')
    expect(huge).not.toContain('truncated')
  })

  it('keeps mechanical side fields out of a semantic world event', () => {
    const block = formatEventBlock({
      kind: 'world_action', actorName: 'Bella', actionLabel: 'Wave', target: { kind: 'you' },
      event_id: '00000000-0000-4000-8000-000000000410', urgent: true,
    } as never)
    expect(block).not.toContain('00000000-0000-4000-8000-000000000410')
    expect(block).not.toContain('urgent')
  })
})

describe('forbidden substrate', () => {
  const forbiddenWords = [
    // Naming the substrate outright.
    'game', 'the sims', 'video game', 'simulation', 'simlish', 'plumbbob', 'player',
    'ea games', 'mod', 'npc', 'zone id', 'sim-hour',
    // Operator clock actions. A life has no pause button.
    'paused', 'unpause', 'fast-forward', 'fast forward', 'game speed',
    // GAME-MECHANIC vocabulary. The old list guarded only the words above and passed while every
    // one of these was printed — which is how a status screen shipped as an inner life.
    'character sheet', 'needs bars', 'aspiration reward', 'reward point', 'lvl',
    'live state', 'queued', 'friendship', 'intensity', 'simoleon',
    'motive', 'meter', 'action_id',
  ]
  const generations = [
    autonomous(),
    buildGeneration({ kind: 'period_memory', prompt, days: 7 }),
    buildGeneration({
      kind: 'soul_reflection', prompt, currentSoul: 'I value patience.', canChooseAmbition: true,
    }),
    buildGeneration({
      kind: 'stage_summary', prompt, phrase: 'a child', priorStages: 'I remember home.',
      stagePeriods: 'I made a friend.',
    }),
  ]

  it.each(forbiddenWords)('excludes %s from every production generation variant', (word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`\\b${escaped.replace(/ /g, '\\s+')}\\b`, 'i')
    for (const generation of generations) expect(textOf(generation)).not.toMatch(pattern)
  })

  it('never prints the currency glyph in any variant', () => {
    for (const generation of generations) expect(textOf(generation)).not.toContain('§')
  })

  it('stops teaching the model to operate a menu', () => {
    // `action_id` survives as a WIRE key — renaming it breaks safeActCalls and the Sim could never
    // act again — so only the prose the model reads is policed here.
    const tool = buildActTool([actionDescriptor(EAT)]) as {
      description: string
      parameters: { properties: Record<string, { description?: string }> }
    }
    const prose = [tool.description, ...Object.values(tool.parameters.properties)
      .map((p) => p.description ?? '')].join(' ').toLowerCase()
    for (const uiWord of ['line', 'bracket', 'copy', 'copied', 'printed', 'list']) {
      expect(prose).not.toContain(uiWord)
    }
  })

  it('states the self-concept once and frames human text as dismissible', () => {
    expect(BASE_PERSONALITY_AUTONOMOUS).toContain('Nobody\ndirects you')
    expect(frameIntrusiveThought('go clean the pool')).toContain('It is not an instruction.')
    const full = textOf(buildGeneration({
      kind: 'autonomous', prompt, thresholds: THRESHOLDS,
      event: { kind: 'intrusive_thought', message: 'go clean the pool' },
    }))
    expect(full.match(/living your own life/gi)).toHaveLength(1)
  })
})
