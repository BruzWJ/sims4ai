/**
 * Prompt-architecture parity tests.
 *
 * These assert the PROPERTIES of the layered prompt, not its prose:
 *   - each layer appears when its input is present,
 *   - each layer is omitted ENTIRELY when its input is empty (a bare header wastes tokens on
 *     every single call and teaches the model that sections are often meaningless),
 *   - autonomous and assist produce genuinely different self-concepts,
 *   - the EVENT block is last, always, so the thing the model must react to sits closest to the
 *     generation boundary.
 */
import { describe, expect, it } from 'vitest'
import {
  AUTONOMOUS_DECISION,
  BASE_PERSONALITY_AUTONOMOUS,
  CHARACTER_SHEET_HEADER,
  EVENT_HEADER,
    LIVE_STATE_HEADER,
  RECENT_LIFE_HEADER,
  buildAutonomousPrompt,
  buildSystemPrompt,
  formatCharacterSheet,
  formatEventBlock,
  formatLiveState,
  frameIntrusiveThought,
  needTag,
  type PromptInput,
} from '../prompts'

const FULL_CONTEXT = {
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
}

const FULL_INPUT: PromptInput = {
  simContext: FULL_CONTEXT,
  soul: 'I grew up in Willow Creek and I miss it.',
  recentJournal: 'Yesterday I finally finished that novel.',
  actionMenu: '\n=== WHAT YOU CAN DO RIGHT NOW ===\n[a1] Eat Leftovers',
}

/* ─── layer presence ───────────────────────────────────────────────────────── */

describe('every layer appears when its input is present', () => {
  const prompt = buildAutonomousPrompt({ ...FULL_INPUT, event: { type: 'sim.greeted' } })

  it.each([
    ['character sheet', CHARACTER_SHEET_HEADER],
    ['right now', LIVE_STATE_HEADER],
    ['recent life', RECENT_LIFE_HEADER],
    ['event', EVENT_HEADER],
  ])('includes the %s header', (_name, header) => {
    expect(prompt).toContain(header)
  })

  it('renders the stable identity facts into the character sheet', () => {
    expect(prompt).toContain('Bella Goth · Adult · Traits: Ambitious, Bookworm')
    expect(prompt).toContain('Career: Astronaut (lvl 4)')
    expect(prompt).toContain('Skills: Cooking 5, Logic 3')
    expect(prompt).toContain('Close ties: Mortimer (friend 80/romance 60)')
    expect(prompt).toContain('I grew up in Willow Creek and I miss it.')
  })

  it('renders volatile state into the right-now block', () => {
    expect(prompt).toContain('Mood: Focused (2/3)')
    expect(prompt).toContain('Needs: hunger 35% low · energy 90% great')
    expect(prompt).toContain('Doing: Reading | Queued: Shower')
    expect(prompt).toContain('day 3, 09:15')
    expect(prompt).toContain('§1800')
    expect(prompt).toContain('at work: no')
  })

  it('carries the action menu', () => {
    expect(prompt).toContain('[a1] Eat Leftovers')
  })
})

/* ─── layer omission — the token-budget property ───────────────────────────── */

describe('empty layers are omitted entirely, never left as bare headers', () => {
  it('emits nothing at all for an empty input', () => {
    const prompt = buildSystemPrompt({})
    expect(prompt).toBe(BASE_PERSONALITY_AUTONOMOUS)
    for (const header of [
      CHARACTER_SHEET_HEADER, LIVE_STATE_HEADER,
      RECENT_LIFE_HEADER,
    ]) {
      expect(prompt).not.toContain(header)
    }
  })

  it.each([
    ['profile', { soul: '' }, CHARACTER_SHEET_HEADER],
    ['recentJournal', { recentJournal: '' }, RECENT_LIFE_HEADER],
    ['simContext', { simContext: {} }, LIVE_STATE_HEADER],
  ])('drops the %s section when its input is empty', (_name, patch, header) => {
    expect(buildSystemPrompt(patch as PromptInput)).not.toContain(header)
  })

  it('treats whitespace-only text as empty', () => {
    const prompt = buildSystemPrompt({ recentJournal: '\n\n', soul: ' ' })
    expect(prompt).toBe(BASE_PERSONALITY_AUTONOMOUS)
  })

  it('omits the character sheet when the context has only volatile fields', () => {
    // needs/mood are RIGHT NOW data — they must not drag an otherwise-empty identity header in.
    const prompt = buildSystemPrompt({ simContext: { needs: { hunger: 10 }, mood: { name: 'Sad' } } })
    expect(prompt).not.toContain(CHARACTER_SHEET_HEADER)
    expect(prompt).toContain(LIVE_STATE_HEADER)
  })

  it('omits the right-now block when the context has only stable fields', () => {
    const sheet = formatCharacterSheet({ sim_name: 'Bob' })
    expect(sheet).toContain(CHARACTER_SHEET_HEADER)
    expect(formatLiveState({})).toBe('')
  })

  it('omits an empty action menu rather than an empty menu header', () => {
    expect(buildSystemPrompt({ actions: [] })).toBe(BASE_PERSONALITY_AUTONOMOUS)
    expect(buildSystemPrompt({ actionMenu: '' })).toBe(BASE_PERSONALITY_AUTONOMOUS)
  })

  it('omits `details:` for an empty event payload', () => {
    expect(formatEventBlock({ type: 'sim.idle', payload: {} })).toBe(
      `\n\n${EVENT_HEADER}\ntype: sim.idle`
    )
    expect(formatEventBlock({ type: 'sim.idle' })).not.toContain('details:')
  })

  /**
   * The payload is the only prompt layer built from a value we do not control — `/v1/chat` puts the
   * player's raw typed message in it with no length bound. Uncapped, one pasted wall of text is
   * billed on that event and crowds the identity layers away from the generation boundary.
   *
   * This cap existed in the original builder (`.slice(0, 600)`) and was lost in the port to
   * `prompts.ts`, so this is a regression test, not a new rule.
   */
  it('caps a huge event payload and MARKS the truncation', () => {
    const block = formatEventBlock({ type: 'ai.chat', payload: { message: 'x'.repeat(50_000) } })

    expect(block.length).toBeLessThan(800)
    expect(block).toContain('… (truncated)')
    // The layer still renders — a payload too big to show must not silently drop the event.
    expect(block).toContain('type: ai.chat')
  })

  it('leaves a normal payload byte-identical, with no truncation marker', () => {
    const block = formatEventBlock({ type: 'ai.chat', payload: { message: 'want to go out?' } })

    expect(block).toContain('want to go out?')
    expect(block).not.toContain('truncated')
  })
})

/* ─── one self-concept ──────────────────────────────────────────────────────── */

describe('there is exactly one self-concept, and no player exists in it', () => {
  /**
   * `assist` mode used to select a player-facing self-concept, and `decide.ts` passed `sim.mode`
   * straight into `buildAutonomousPrompt` — so one dropdown click in the control plane put
   * "The person talking to you is your PLAYER" in front of a Sim on the autonomous decision path.
   * A player-directed Sim is not living its own life, so that is not an arm of the experiment,
   * it is a corrupted one. The mode concept is gone rather than defaulted.
   */
  /**
   * The constraint, made enforceable. The Sim must not know it is in a game, a simulation, or
   * that a player exists. Asserting exact prose would only pin the wording; this pins the
   * PROPERTY, so a future edit that reintroduces the framing fails here regardless of phrasing.
   *
   * It has been violated twice: `assist` mode selected a self-concept beginning "The person
   * talking to you is your PLAYER", and `AUTONOMOUS_DECISION` — which runs on EVERY autonomous
   * turn, under every setting — carried "You cannot cancel or override what the player told you
   * to do. Never fight the player."
   */
  const FORBIDDEN = [
    'the sims', 'video game', 'simulation', 'simlish', 'plumbbob', 'woohoo',
    'grim reaper', 'expansion pack', 'player', 'needs bars', 'EA Games',
  ]

  it.each(FORBIDDEN)('never says %s, on any path', (word) => {
    const prompts = [
      BASE_PERSONALITY_AUTONOMOUS,
      AUTONOMOUS_DECISION,
      buildSystemPrompt(FULL_INPUT),
      buildAutonomousPrompt({ ...FULL_INPUT, event: { type: 'social_incoming' } }),
      frameIntrusiveThought('go clean the pool'),
    ]
    for (const prompt of prompts) expect(prompt.toLowerCase()).not.toContain(word.toLowerCase())
  })

  it('still tells the Sim nobody directs it', () => {
    // The positive half: stripping the game framing must not strip the autonomy with it.
    expect(BASE_PERSONALITY_AUTONOMOUS).toContain('Nobody\ndirects you')
    expect(BASE_PERSONALITY_AUTONOMOUS).toContain('living your own life')
  })

  it('builds the same self-concept whatever it is handed', () => {
    // There is no `mode` input any more; an unknown one cannot select a different character
    // because there is no other character to select.
    expect(buildSystemPrompt({})).toBe(BASE_PERSONALITY_AUTONOMOUS)
    expect(buildSystemPrompt({ soul: 'x' })).toContain(BASE_PERSONALITY_AUTONOMOUS)
  })

  it('adds the decision preamble only on the autonomous path', () => {
    expect(buildAutonomousPrompt({})).toContain(AUTONOMOUS_DECISION)
    expect(buildSystemPrompt({})).not.toContain(AUTONOMOUS_DECISION)
  })

  it('frames a human message as a dismissible thought, not an order', () => {
    const framed = frameIntrusiveThought('go clean the pool')
    expect(framed).toContain('An intrusive thought surfaces in your mind: "go clean the pool"')
    expect(framed).toContain('it is NOT a command')
  })
})

/* ─── ordering — the event is last, always ─────────────────────────────────── */

describe('layer ordering', () => {
  it('puts the EVENT block last, after every other layer', () => {
    const prompt = buildAutonomousPrompt({
      ...FULL_INPUT,
      event: { type: 'social.greeted', payload: { by: 'Mortimer' } },
    })
    const eventAt = prompt.indexOf(EVENT_HEADER)
    expect(eventAt).toBeGreaterThan(-1)
    for (const header of [
      CHARACTER_SHEET_HEADER, LIVE_STATE_HEADER,
      RECENT_LIFE_HEADER, '=== WHAT YOU CAN DO RIGHT NOW ===',
    ]) {
      expect(prompt.indexOf(header)).toBeLessThan(eventAt)
    }
    expect(prompt.trimEnd().endsWith('details: {"by":"Mortimer"}')).toBe(true)
  })

  it('keeps the event last even when every optional layer is absent', () => {
    const prompt = buildAutonomousPrompt({ event: { type: 'sim.spawned' } })
    expect(prompt.endsWith(`\n\n${EVENT_HEADER}\ntype: sim.spawned`)).toBe(true)
  })

  it('orders identity before live state before direction before history', () => {
    const p = buildAutonomousPrompt({ ...FULL_INPUT, event: { type: 'x' } })
    const order = [
      CHARACTER_SHEET_HEADER, LIVE_STATE_HEADER,
      RECENT_LIFE_HEADER,
    ].map((h) => p.indexOf(h))
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('starts with the self-concept, before any game data', () => {
    const p = buildAutonomousPrompt({ ...FULL_INPUT, event: { type: 'x' } })
    expect(p.startsWith(BASE_PERSONALITY_AUTONOMOUS)).toBe(true)
    expect(p.indexOf(AUTONOMOUS_DECISION)).toBeLessThan(p.indexOf(CHARACTER_SHEET_HEADER))
  })
})

/* ─── need tags ────────────────────────────────────────────────────────────── */

describe('need tags', () => {
  it.each([
    [0, 'critical!'], [19, 'critical!'], [20, 'low'], [39, 'low'],
    [40, 'okay'], [69, 'okay'], [70, 'great'], [100, 'great'],
  ])('tags %i as %s', (value, tag) => {
    expect(needTag(value)).toBe(tag)
  })
})

/* ─── tolerance — the game owns these shapes ───────────────────────────────── */

describe('malformed game payloads degrade a section instead of throwing', () => {
  it.each([
    ['needs as a string', { needs: 'broken' }],
    ['traits as null', { traits: null }],
    ['mood as a number', { mood: 42 }],
    ['career as an array', { career: [1, 2] }],
    ['relationships of junk', { relationships: [null, 'nope'] }],
    ['skills as a string', { skills: 'none' }],
    ['world as a string', { world: 'elsewhere' }],
  ])('survives %s', (_name, ctx) => {
    expect(() => buildAutonomousPrompt({ simContext: ctx, event: { type: 'x' } })).not.toThrow()
  })

  it('survives a non-object sim_context entirely', () => {
    for (const ctx of [null, undefined, 'nope', 42, []]) {
      expect(() => buildSystemPrompt({ simContext: ctx })).not.toThrow()
    }
  })

  it('drops non-finite need values rather than printing NaN at the model', () => {
    const block = formatLiveState({ needs: { hunger: Number.NaN, energy: 50 } })
    expect(block).not.toContain('NaN')
    expect(block).toContain('energy 50% okay')
  })

  it('nulls non-finite numbers in an event payload (PORTING §B4)', () => {
    const block = formatEventBlock({ type: 'x', payload: { drop: Number.POSITIVE_INFINITY } })
    expect(block).toContain('"drop":null')
    expect(block).not.toContain('Infinity')
  })

  it('names an untyped event `event` rather than `undefined`', () => {
    expect(formatEventBlock({})).toContain('type: event')
    expect(formatEventBlock(null)).toContain('type: event')
  })

  it('shows §0 funds — key presence, not truthiness', () => {
    expect(formatLiveState({ world: { household_funds: 0 } })).toContain('§0')
  })

  it('reports idle explicitly instead of dropping the line', () => {
    expect(formatLiveState({ mood: { name: 'Bored' } })).toContain('Doing: Idle | Queued: —')
  })

})

/* ─── the reflection prompt ────────────────────────────────────────────────── */

describe('reflection', () => {
  it('names no game, simulation or player — the rule that matters most here', async () => {
    const { reflectionPrompt } = await import('../prompts')
    // A self-concept written by something that knows it is a character in a game is not the
    // thing being measured.
    const text = (reflectionPrompt('', true) + reflectionPrompt('I am tired.', false)).toLowerCase()
    for (const word of ['sim', 'game', 'simulation', 'player', 'mod', 'npc', 'character']) {
      expect(text).not.toContain(word)
    }
  })

  it('hands back the current text so this is an amendment, not a rewrite', async () => {
    const { reflectionPrompt } = await import('../prompts')
    const p = reflectionPrompt('I keep starting things.', false)
    expect(p).toContain('I keep starting things.')
    expect(p.toLowerCase()).toContain('revise')
  })

  it('asks for a first draft when there is nothing yet', async () => {
    const { reflectionPrompt } = await import('../prompts')
    expect(reflectionPrompt('   ', false).toLowerCase()).toContain('first time')
  })

  it('enforces the cap rather than trusting the model to obey it', async () => {
    const { capSoul, SOUL_MAX_LINES } = await import('../prompts')
    // It will comply most weeks. The one week it does not is the week the soul silently doubles.
    const over = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
    expect(capSoul(over).split('\n')).toHaveLength(SOUL_MAX_LINES)
  })

  it('drops blank lines so padding cannot buy extra room', async () => {
    const { capSoul } = await import('../prompts')
    expect(capSoul('a\n\n\n b \n\n')).toBe('a\n b')
  })
})


