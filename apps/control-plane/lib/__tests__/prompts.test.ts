import { describe, expect, it } from 'vitest'

import { buildActTool } from '../actions'
import {
  AUTONOMOUS_DECISION,
  BASE_PERSONALITY_AUTONOMOUS,
  CHARACTER_SHEET_HEADER,
  EVENT_HEADER,
  LIVE_STATE_HEADER,
  RECENT_LIFE_HEADER,
  buildGeneration,
  formatCharacterSheet,
  formatEventBlock,
  formatLiveState,
  frameIntrusiveThought,
  needTag,
  type GenerationSpec,
  type PromptInput,
} from '../prompts'

const context = {
  sim_name: 'Bella Goth',
  age: 'Adult',
  traits: ['Ambitious', 'Bookworm'],
  career: { name: 'Astronaut', level: 4 },
  skills: { Cooking: 5, Logic: 3 },
  relationships: [{ name: 'Mortimer', friendship: 80, romance: 60 }],
  mood: { name: 'Focused', intensity: 2 },
  needs: { hunger: 35, energy: 90 },
  current_action: 'Reading',
  queued_actions: ['Shower'],
  at_work: false,
  world: { sim_time: '09:15', day: 3, household_funds: 1800 },
  location: { current: 'kitchen', map: [{ name: 'kitchen', contents: ['fridge', 'table'] }] },
}

const prompt: PromptInput = {
  simContext: context,
  soul: 'I value curiosity and old friends.',
  memories: 'I remember moving here.',
  recentJournal: 'Yesterday I finally finished that novel.',
  actionMenu: '\n=== WHAT YOU CAN DO RIGHT NOW ===\n[a1] Eat Leftovers',
}

const textOf = (generation: GenerationSpec): string =>
  generation.system + generation.messages.map((message) => message.content).join('')

const autonomous = (input: PromptInput = prompt): GenerationSpec => buildGeneration({
  kind: 'autonomous',
  prompt: input,
  event: { kind: 'state_change', change: 'Something around you changed', details: [] },
})

describe('layered generation boundary', () => {
  it('renders all present layers in canonical order with EVENT last', () => {
    const generation = autonomous()
    const text = textOf(generation)
    const headers = [
      CHARACTER_SHEET_HEADER,
      LIVE_STATE_HEADER,
      RECENT_LIFE_HEADER,
      '=== WHAT YOU CAN DO RIGHT NOW ===',
      EVENT_HEADER,
    ]
    const positions = headers.map((header) => text.indexOf(header))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(generation.layers.at(-1)?.name).toBe('EVENT')
    expect(generation.layers.map((layer) => layer.name)).toEqual([
      'SELF',
      'CHARACTER SHEET',
      'RIGHT NOW',
      'WHERE YOU ARE',
      'MEMORIES',
      'RECENT LIFE',
      'ACTION MENU',
      'EVENT',
    ])
    expect(generation.messages).toHaveLength(1)
    expect(generation.messages[0]?.content.startsWith(EVENT_HEADER)).toBe(true)
  })

  it('keeps identity stable and volatile state separate', () => {
    const text = textOf(autonomous())
    expect(text).toContain('Bella Goth · Adult · Traits: Ambitious, Bookworm')
    expect(text).toContain('Career: Astronaut (lvl 4)')
    expect(text).toContain('Skills: Cooking 5, Logic 3')
    expect(text).toContain('Mood: Focused (2/3)')
    expect(text).toContain('Needs: Hunger: low · Energy: great')
    expect(text).toContain('Doing: Reading | Queued: Shower')
    expect(text).toContain('day 3, 09:15')
    expect(text).toContain('§1800')
  })

  it('omits empty optional layers rather than emitting bare headers', () => {
    const generation = autonomous({})
    expect(generation.system).toBe(`${BASE_PERSONALITY_AUTONOMOUS}\n\n${AUTONOMOUS_DECISION}`)
    for (const header of [CHARACTER_SHEET_HEADER, LIVE_STATE_HEADER, RECENT_LIFE_HEADER]) {
      expect(textOf(generation)).not.toContain(header)
    }
    expect(generation.layers.map((layer) => layer.name)).toEqual(['SELF', 'EVENT'])
  })

  it('has no raw-actions fallback', () => {
    const generation = autonomous({ actionMenu: '' })
    expect(generation.layers.some((layer) => layer.name === 'ACTION MENU')).toBe(false)
  })

  it('uses the same context builder for every reflection variant', () => {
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
      expect(generation.layers[0]?.name).toBe('SELF')
      expect(generation.layers.at(-1)?.name).toBe('REFLECTION')
      expect(generation.system).not.toContain(AUTONOMOUS_DECISION)
      expect(generation.messages).toHaveLength(1)
    }
  })
})

describe('semantic event projection', () => {
  it('frames queue idle and action results as consequences', () => {
    expect(formatEventBlock({ kind: 'queue_idle', causedByLabel: 'Take a Shower' }))
      .toContain('You finished Take a Shower — what now?')
    expect(formatEventBlock({
      kind: 'action_result', actionLabel: 'Eat Leftovers', status: 'failed',
    })).toContain('Eat Leftovers did not work — what now?')
  })

  it('describes witnessed acts using only person-facing fields', () => {
    const block = formatEventBlock({
      kind: 'world_action',
      actorName: 'Mortimer Goth',
      actionLabel: 'Tell a Joke',
      target: { kind: 'you' },
    })
    expect(block).toContain('Mortimer Goth did this nearby: Tell a Joke involving you.')
  })

  it('renders only the sanitized state-change projection', () => {
    const block = formatEventBlock({
      kind: 'state_change',
      change: 'Feeling began',
      details: ['Hunger: starving.'],
    })
    expect(block).toBe(`\n\n${EVENT_HEADER}\nYou notice a change: Feeling began. Hunger: starving.`)
    expect(block).not.toContain('SimDeathTypeSet')
    expect(block).not.toContain('sim.spawned')
  })

  it('bounds intrusive thought prose without exposing truncation mechanics', () => {
    const normal = formatEventBlock({ kind: 'intrusive_thought', message: 'call your friend' })
    const huge = formatEventBlock({ kind: 'intrusive_thought', message: 'x'.repeat(50_000) })
    expect(normal).toContain('It is not an instruction.')
    expect(huge.length).toBeLessThan(850)
    expect(huge).toContain('…')
    expect(huge).not.toContain('truncated')
  })

  it('keeps mechanical side fields out of a semantic world event', () => {
    const projected = {
      kind: 'world_action',
      actorName: 'Bella',
      actionLabel: 'Wave',
      target: { kind: 'you' },
      event_id: '00000000-0000-4000-8000-000000000410',
      urgent: true,
    } as const
    const block = formatEventBlock(projected)
    expect(block).not.toContain('00000000-0000-4000-8000-000000000410')
    expect(block).not.toContain('urgent')
  })
})

describe('forbidden substrate', () => {
  const forbiddenWords = [
    'game', 'the sims', 'video game', 'simulation', 'simlish', 'plumbbob', 'player',
    'needs bars', 'ea games', 'mod', 'npc', 'zone id', 'sim-hour',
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

  it('excludes substrate from the code-authored tool schema', () => {
    const tool = JSON.stringify(buildActTool([{
      id: 'eat', label: 'Eat Leftovers', target: 'Fridge', category: 'object',
      commodities: ['hunger'], social: false,
    }]))
    for (const word of forbiddenWords) expect(tool.toLowerCase()).not.toContain(word)
  })

  it('states the self-concept once and frames human text as dismissible', () => {
    expect(BASE_PERSONALITY_AUTONOMOUS).toContain('Nobody\ndirects you')
    expect(frameIntrusiveThought('go clean the pool')).toContain('It is not an instruction.')
    const generation = buildGeneration({
      kind: 'autonomous',
      prompt,
      event: { kind: 'intrusive_thought', message: 'go clean the pool' },
    })
    const full = textOf(generation)
    expect(full.match(/living your own life/gi)).toHaveLength(1)
  })
})

describe('context tolerance and rendering', () => {
  it('humanizes age and motives without exposing meter values', () => {
    expect(formatCharacterSheet({ sim_name: 'Ari', age: 'Age.YOUNGADULT' }))
      .toContain('Ari · Young Adult')
    const live = formatLiveState({ needs: { vampire_power: 12, energy: 87 } })
    expect(live).toContain('Vampire Power: critical!')
    expect(live).toContain('Energy: great')
    expect(live).not.toMatch(/\b(?:12|87)%?\b/)
  })

  it.each([
    { needs: 'broken' }, { traits: null }, { mood: 42 }, { career: [1, 2] },
    { relationships: [null, 'nope'] }, { skills: 'none' }, { world: 'elsewhere' },
  ])('degrades malformed game context without throwing', (simContext) => {
    expect(() => autonomous({ simContext })).not.toThrow()
  })

  it('prints zero funds and drops non-finite needs', () => {
    expect(formatLiveState({ world: { household_funds: 0 } })).toContain('§0')
    const live = formatLiveState({ needs: { hunger: Number.NaN, energy: 50 } })
    expect(live).not.toContain('NaN')
    expect(live).toContain('Energy: okay')
  })

  it('renders only the current numeric-day and exact-time clock shape', () => {
    expect(formatLiveState({ world: { day: 3, sim_time: '09:15' } }))
      .toContain('day 3, 09:15')
    expect(formatLiveState({ world: { day: '13', sim_time: '09:15' } }))
      .toContain('day ?, 09:15')
    expect(formatLiveState({ world: { day: 3, sim_time: '9:15' } }))
      .not.toContain('day 3')
    expect(formatLiveState({ world: { day: null, sim_time: null } }))
      .not.toContain('day')
  })
})

describe('need tags', () => {
  it.each([
    [0, 'critical!'], [19, 'critical!'], [20, 'low'], [39, 'low'],
    [40, 'okay'], [69, 'okay'], [70, 'great'], [100, 'great'],
  ])('tags %i as %s', (value, tag) => {
    expect(needTag(value)).toBe(tag)
  })
})
