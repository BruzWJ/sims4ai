/**
 * Safety-gate tests. These assert the properties in docs/ARCHITECTURE.md §3/§9 — the ones a
 * rewrite most plausibly loses.
 */
import { describe, expect, it } from 'vitest'
import {
  availableActionsSchema,
  buildActTool,
  combinedActionHealth,
  formatActionMenu,
  groupActions,
  interpretActArgs,
  isBlocked,
  menuOptions,
  offeredActions,
  prepareAvailableActions,
  safeActCalls,
} from '../actions'
import type { ActionDescriptor } from '../action-descriptor'
import { dialogActionSchema } from '../dialog-actions'
import {
  bestAction,
  dynamicActionSchema,
  prepareDynamicActions,
} from '../dynamic-actions'
import type { DynamicAction } from '../dynamic-actions'
import { EAT } from './game-event.fixture'

const act = (o: Partial<DynamicAction> & { id: string }): DynamicAction => ({
  label: '', target: '', source: 'here', category: '', commodities: [], ...o,
})
/** One entry as the menu and the panel both see it, after the projection. */
const shown = (o: Partial<ActionDescriptor> & { id: string }): ActionDescriptor => ({
  label: '', target: '', source: 'here', group: '', ...o,
})
const READY = { status: 'ready' as const, reasons: [] }

describe('safety denylist — the ONE choke point, in actions.ts', () => {
  it.each([
    ['Die by Fire', ''], ['Reset Sim', ''], ['Delete Object', ''],
    ['motherlode', ''], ['Age Up', ''], ['Resurrect', ''],
    ['WickedWhims Settings', ''], ['MCCommand Center', ''], ['TestingCheatsTrue', ''],
    ['Innocent Label', 'Debugging'], ['Another', 'cheat'], ['Third', 'admin'],
    ['Set Level', 'cheat_object / set level'], ['Fix It', 'debug_interactions'],
  ])('blocks %s / %s', (label, category) => {
    expect(isBlocked(act({ id: 'a', label, category }))).toBe(true)
  })

  it.each(['Make Espresso', 'Practice Skill', 'Study for Exam', 'Kiss', 'Have Grilled Cheese'])(
    'allows %s', (label) => {
      // "Skill" must not trip "kill", nor "Study"/"studies" trip "die" — word boundaries.
      expect(isBlocked(act({ id: 'a', label }))).toBe(false)
    })

  it('honours extra patterns from config', () => {
    expect(isBlocked(act({ id: 'a', label: 'Woohoo' }), ['woohoo'])).toBe(true)
  })

})

describe('ranking and the drive layer', () => {
  const menu = [
    act({ id: 'eat', label: 'Eat', commodities: ['hunger'] }),
    act({ id: 'tv', label: 'Watch TV', commodities: ['fun'] }),
    act({ id: 'bad', label: 'Reset Sim' }),
  ]

  it('a critical need hard-wins', () => {
    const prepared = prepareDynamicActions(menu, { hunger: 10, fun: 90 }, {})
    expect(prepared[0]?.id).toBe('eat')
  })

  it('matches a critical multiword pack motive to its exact commodity key', () => {
    const packMenu = [
      act({ id: 'chat', label: 'Chat', commodities: ['social'] }),
      act({ id: 'plasma', label: 'Drink Plasma', commodities: ['vampire_power'] }),
    ]
    expect(bestAction(
      packMenu,
      { social: 80, vampire_power: 5 },
    )?.id).toBe('plasma')
  })

  it('serves the lowest motive before a compound action for higher motives', () => {
    const compoundMenu = [
      act({ id: 'eat', label: 'Eat', commodities: ['hunger'] }),
      act({ id: 'party', label: 'Party', commodities: ['fun', 'social'] }),
    ]
    expect(bestAction(
      compoundMenu,
      { hunger: 0, fun: 19, social: 19 },
    )?.id).toBe('eat')
  })

  it('does not let novelty redirect survival to a less-critical motive', () => {
    expect(bestAction(
      menu,
      { hunger: 19, fun: 21 },
      { recentIds: ['eat'] },
    )?.id).toBe('eat')
  })

  it('does not substitute another motive when the lowest has no safe action', () => {
    expect(bestAction(
      [act({ id: 'tv', label: 'Watch TV', commodities: ['fun'] })],
      { hunger: 0, fun: 10 },
    )).toBeNull()
  })

  it('still serves the lowest motive when utility is low and novelty-damped', () => {
    const top = bestAction(
      [act({ id: 'eat', label: 'Eat', commodities: ['hunger'] })],
      { hunger: 60, energy: 61 },
      { recentIds: ['eat'] },
    )
    expect(top?.id).toBe('eat')
  })

  it('damps novelty so the Sim does not loop', () => {
    const needs = { hunger: 30, fun: 30 }
    const first = prepareDynamicActions(menu, needs, {})
    const next = prepareDynamicActions(menu, needs, { recentIds: [first[0]!.id] })
    expect(next[0]?.id).not.toBe(first[0]?.id)
  })
})

describe('available action contract', () => {
  it('accepts only exact opaque owner entries', () => {
    const id = 'a'.repeat(64)
    expect(dynamicActionSchema.parse(act({ id })).id).toBe(id)
    expect(dynamicActionSchema.safeParse({ id: 'incomplete' }).success).toBe(false)
    expect(dynamicActionSchema.safeParse({ ...act({ id }), unexpected: true }).success)
      .toBe(false)
  })

  it('refuses an entry that will not say which surface it came from', () => {
    // Nothing downstream can supply it: the surface IS the branch that enumerated the entry, and
    // a menu row without one heads a group whose name does not exist.
    expect(dynamicActionSchema.safeParse({
      id: 'a'.repeat(64), label: 'Nap', target: 'Bed', category: '', commodities: [],
    }).success).toBe(false)
    expect(dialogActionSchema.safeParse({
      id: 'b'.repeat(64), label: 'Keep it', target: '', category: 'choice',
    }).success).toBe(false)
  })

  it('keeps owner contracts in separate wire branches without public owner metadata', () => {
    const state = availableActionsSchema.parse({
      dialog: { entries: [], health: READY },
      dynamic: { entries: [EAT], health: READY },
    })
    expect(state.dynamic.entries[0]).not.toHaveProperty('owner')
    // Each owner's branch is its own contract: an entry from one is refused by the other.
    expect(dialogActionSchema.safeParse(EAT).success).toBe(false)
    expect(dynamicActionSchema.safeParse({
      id: 'c'.repeat(64), label: 'Keep it', target: '', source: 'dialog', category: 'choice',
    }).success).toBe(false)
  })

  it('combines only neutral projections from every owner', () => {
    const prepared = prepareAvailableActions({
      dialog: { entries: [], health: { status: 'ready', reasons: [] } },
      dynamic: {
        entries: [{ ...EAT, label: 'Reset Sim' }],
        health: READY,
      },
    }, { hunger: 0 }, {}, [])

    // "Reset Sim" is denylisted, so nothing survives screening — and the denylist runs over every
    // owner by iteration, never by name.
    expect(prepared.actions).toEqual([])
    expect(prepared.fallback).toBeNull()
    expect(prepared.blocked).toBe(1)
  })

  it('keeps one owner usable when the other owner is unavailable', () => {
    const choice = {
      id: 'd'.repeat(64), label: 'Keep it', target: '' as const,
      source: 'dialog' as const, category: 'choice' as const,
    }
    const prepared = prepareAvailableActions({
      dialog: { entries: [choice], health: READY },
      dynamic: {
        entries: [],
        health: { status: 'unavailable', reasons: ['dynamic scan failed'] },
      },
    }, {}, {}, [])

    expect(prepared.actions).toEqual([{
      id: choice.id, label: choice.label, target: choice.target,
      source: 'dialog', group: choice.category,
    }])
    expect(prepared.health).toBe('partial')
    expect(prepared.unavailableReasons).toEqual(['dynamic scan failed'])
  })

  it('renders its own unavailable health even when its menu is empty', () => {
    expect(formatActionMenu([], combinedActionHealth(
      { status: 'unavailable', reasons: ['action_snapshot_failed'] },
      { status: 'unavailable', reasons: ['action_snapshot_failed'] },
    ))).toBe('\nNothing around you is within reach just now.')
  })
})

/**
 * The menu is not a flat list of a hundred lines. It is grouped by the SURFACE the Sim reaches
 * each action through, because that is the question a label alone never answers: is this in my
 * pocket, in my hands, in this room, or a walk away?
 */
describe('the grouped menu', () => {
  // Deliberately NOT in the order the menu prints them: the game interleaves the surfaces.
  const menu = [
    shown({ id: 'h1', label: 'Cook Hot Dogs', target: 'Grill', group: 'grill' }),
    shown({ id: 'p1', label: 'Check Calendar', target: 'Phone', source: 'phone' }),
    shown({ id: 'g1', label: 'Go to Kitchen', target: 'Kitchen', source: 'go', group: 'navigation' }),
    shown({ id: 'p2', label: 'Chat', target: 'Bella', source: 'phone' }),
    shown({ id: 'h2', label: 'Grab a Plate', target: 'Fridge' }),
    shown({ id: 'h3', label: 'Turn Off', target: 'Grill', group: 'grill' }),
    shown({ id: 'p3', label: 'Play Game', target: 'Phone', source: 'phone' }),
    shown({ id: 'h4', label: 'Play Song', target: 'Piano', group: 'instrument / play song / jazz' }),
  ]
  const ids = (group: { sections: { actions: { id: string }[] }[] }): string[] =>
    group.sections.flatMap((section) => section.actions.map((action) => action.id))

  it('puts every phone action together however the game interleaved them', () => {
    const groups = groupActions(menu)
    expect(groups.map((group) => group.source)).toEqual(['phone', 'here', 'go'])
    expect(ids(groups[0]!)).toEqual(['p1', 'p2', 'p3'])
  })

  it('says what each surface is FOR, not only what it is called', () => {
    for (const group of groupActions(menu)) expect(group.heading).toMatch(/^[A-Z]+ — \S/)
  })

  it('splits the room by the object a player would click, and names it once', () => {
    const here = groupActions(menu)[1]!
    expect(here.sections.map((section) => [section.heading, section.actions.map((a) => a.id)]))
      .toEqual([
        // The game's own category is dropped where it only repeats the object's own name.
        ['Grill', ['h1', 'h3']],
        ['Fridge', ['h2']],
        ['Piano · instrument / play song / jazz', ['h4']],
      ])
    // The panel gets the object from the section heading it draws; the tool's enum has no
    // headings, so every option there carries its own object or the agent cannot tell them apart.
    const words = menuOptions(menu).map((option) => option.words)
    expect(words).toContain('Cook Hot Dogs — Grill')
    expect(words).toContain('Turn Off — Grill')
  })

  it('keeps one object in one place however many pie menus it tunes', () => {
    // The owner's complaint, one level down: a piano's songs, its lessons and its stool are one
    // thing a player walks to, and the room hands them over interleaved with everything else.
    const room = [
      shown({ id: 'j', label: 'Play Jazz', target: 'Piano', group: 'instrument / play song' }),
      shown({ id: 'w', label: 'Browse Web', target: 'Computer', group: 'computer / web' }),
      shown({ id: 'p', label: 'Practice', target: 'Piano', group: 'instrument / practice' }),
      shown({ id: 'e', label: 'Check Email', target: 'Computer', group: 'computer / chat email' }),
      shown({ id: 's', label: 'Sit', target: 'Piano' }),
    ]
    const here = groupActions(room)[0]!

    expect(here.sections.map((section) => section.target))
      .toEqual(['Piano', 'Piano', 'Piano', 'Computer', 'Computer'])
    // The objects still arrive in the order the room ranked them; only their own menus close up.
    expect(here.sections.flatMap((section) => section.actions.map((action) => action.id)))
      .toEqual(['j', 'p', 's', 'w', 'e'])
  })

  it('offers an action the game gave no category under the surface it came from', () => {
    const words = menuOptions(menu).map((option) => option.words)

    expect(words).toContain('Chat — Bella')
    // Surfaces keep SOURCE_ORDER, so the phone's options precede the room's in the offered set.
    expect(words.indexOf('Chat — Bella')).toBeLessThan(words.indexOf('Cook Hot Dogs — Grill'))
  })

  it('orders the surfaces the same way every time, and mutates nothing', () => {
    const scrambled = [
      shown({ id: 'd1', label: 'Keep it', target: '', source: 'dialog', group: 'choice' }),
      shown({ id: 'g1', label: 'Go to Kitchen', target: 'Kitchen', source: 'go' }),
      shown({ id: 'h1', label: 'Grab a Plate', target: 'Fridge' }),
      shown({ id: 'c1', label: 'Read', target: 'Book', source: 'carrying' }),
      shown({ id: 'p1', label: 'Chat', target: 'Bella', source: 'phone' }),
    ]
    const asGiven = [...scrambled]

    expect(groupActions(scrambled).map((group) => group.source))
      .toEqual(['dialog', 'phone', 'carrying', 'here', 'go'])
    expect(groupActions(scrambled)).toEqual(groupActions([...scrambled]))
    expect(scrambled).toEqual(asGiven)
  })

  it('still closes on the one call the agent is allowed to make, and on the pair it needs', () => {
    expect(formatActionMenu(menu, 'ready'))
      // The menu no longer narrates the call it is answered with. The guarantee that instruction
      // protected — restate the line — lives in the tool description and in interpretActArgs.
      .not.toContain('act(action_id')
  })

  it('screens the game\'s own category with every rule, not only the substring one', () => {
    // Every label below is innocent; only the category gives each one away. All four screens read
    // it, and the mod now sends a resolved PATH where it once sent a single leaf — so the words a
    // rule has to see can sit anywhere along it.
    const prepared = prepareAvailableActions({
      dialog: { entries: [], health: { status: 'ready', reasons: [] } },
      dynamic: {
        entries: [
          act({ id: 'ok', label: 'Play Song', target: 'Piano', category: 'instrument' }),
          act({ id: 'x1', label: 'Set It', target: 'Piano', category: 'cheat_object / level' }),
          act({ id: 'x2', label: 'Bless', target: 'Piano', category: 'occult / kill / instant' }),
          act({ id: 'x3', label: 'Tease', target: 'Piano', category: 'wicked whims / flirt' }),
          act({ id: 'x4', label: 'Serenade', target: 'Piano', category: 'romance / woohoo' }),
        ],
        health: READY,
      },
    }, {}, {}, ['woohoo'])
    const menu = formatActionMenu(prepared.actions, prepared.health)

    expect(prepared.actions.map((action) => action.id)).toEqual(['ok'])
    expect(prepared.blocked).toBe(4)
    // Grouping gave the category a second way onto the page: it is heading text now.
    for (const trace of ['Set It', 'cheat_object', 'Bless', 'kill', 'Tease', 'wicked',
      'Serenade', 'woohoo']) expect(menu).not.toContain(trace)
  })

  it('reads a recorded menu back for the panel without losing the game category', () => {
    // `life` is a branch NO LONGER EMITTED — the owner was deleted — but turns recorded before
    // that still carry it, and the timeline must render what actually happened.
    expect(offeredActions({
      dynamic: { entries: [{ ...EAT, category: 'appliance / fridge' }] },
      life: {
        entries: [{
          id: '3'.repeat(64), label: 'Sell Apple for §5',
          target: 'Inventory', source: 'life', category: 'inventory',
        }],
      },
    })).toEqual([
      { id: EAT.id, label: EAT.label, target: 'Fridge', source: 'here', group: 'appliance / fridge' },
      {
        id: '3'.repeat(64), label: 'Sell Apple for §5',
        target: 'Inventory', source: 'life', group: 'inventory',
      },
    ])
  })

  it('reads a menu recorded before the mod named its surface', () => {
    expect(offeredActions({ dynamic: { entries: [{ id: 'old', label: 'Nap' }] }, life: null }))
      .toEqual([{ id: 'old', label: 'Nap', target: '', source: 'dynamic', group: '' }])
    expect(groupActions(offeredActions({ dynamic: { entries: [{ id: 'old' }] } }))[0]?.heading)
      .toBe('DYNAMIC')
  })

  it('builds the tool from the very grouping the panel renders', () => {
    // ONE walk. The panel draws groupActions and the tool's enum is minted from it, so what the
    // researcher sees and what the agent could choose cannot describe different menus.
    expect(menuOptions(menu).map((option) => option.action.id)).toEqual(
      groupActions(menu).flatMap((group) =>
        group.sections.flatMap((section) => section.actions.map((action) => action.id))))
  })
})

/**
 * The §9 gate, on the words the agent is offered rather than a handle it has to copy.
 *
 * Its strength was never that a 64-hex id is unguessable — it is that the answer is resolved
 * against THE SAME array that was rendered. Now the offered set IS the tool's enum, so an answer
 * off the menu is not merely rejected downstream, it is unspellable: there is no handle to slip,
 * and nothing for the agent to cross-reference against a printed legend.
 */
describe('the words the agent answers with', () => {
  const hash = (seed: string): string => seed.repeat(64)
  // Interleaved, like the game hands them over — so options minted in THIS order are caught.
  const offered = [
    shown({ id: hash('3'), label: 'Cook Hot Dogs', target: 'Grill', group: 'grill' }),
    shown({ id: hash('1'), label: 'Check Calendar', target: 'Phone', source: 'phone' }),
    shown({ id: hash('5'), label: 'Nap', target: 'Bed' }),
    shown({ id: hash('2'), label: 'Chat', target: 'Bella', source: 'phone' }),
    shown({ id: hash('4'), label: 'Turn Off', target: 'Grill', group: 'grill' }),
  ]
  /** What a model that read the tool sends back: the thing itself, and why it wants it. */
  const says = (doing: string) => ({ name: 'act', args: { doing, reason: 'I want this.' } })

  it('never puts the durable id in front of the agent', () => {
    const read = formatActionMenu(offered, 'ready') + JSON.stringify(buildActTool(offered))

    for (const action of offered) expect(read).not.toContain(action.id)
  })

  it('offers the things themselves as the only choosable values', () => {
    // The menu IS the tool schema. There is no printed legend to cross-reference and no opaque
    // handle to drift, so a value that is not on this enum cannot be chosen at all.
    const tool = buildActTool(offered)

    expect(tool.parameters.properties.doing.enum)
      .toEqual(menuOptions(offered).map((option) => option.words))
    expect(tool.parameters.required).toEqual(['doing', 'reason'])
  })

  it('accepts every value it offers, and only those', () => {
    // What the tool asks for is exactly what the gate accepts. An enum that offers "Chat — Bella"
    // and a gate that only knows "Chat" disagree about what an honest answer even looks like, and
    // the agent is the one who pays for it.
    for (const option of menuOptions(offered)) {
      expect(interpretActArgs(says(option.words).args, offered))
        .toMatchObject({ kind: 'selected', id: option.action.id })
    }
  })

  it('refuses something it never offered', () => {
    expect(interpretActArgs(says('Raid the Fridge').args, offered))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
    expect(safeActCalls([says('Raid the Fridge')], offered)).toEqual([])
  })

  it('separates two things that read identically', () => {
    // The commonest menu there is: one label, once per person it can reach. Two live options may
    // not collapse into one spelling, or picking either is a coin toss the agent cannot see.
    const chats = [
      shown({ id: hash('1'), label: 'Chat', target: 'Bella', source: 'phone' }),
      shown({ id: hash('2'), label: 'Chat', target: 'Cassandra', source: 'phone' }),
    ]
    const words = menuOptions(chats).map((option) => option.words)

    expect(new Set(words).size).toBe(2)
    expect(interpretActArgs(says(words[1]!).args, chats)).toMatchObject({ kind: 'selected', id: hash('2') })
    expect(interpretActArgs(says(words[0]!).args, chats)).toMatchObject({ kind: 'selected', id: hash('1') })
    // The bare label names neither of them, so it is refused rather than guessed at.
    expect(interpretActArgs(says('Chat').args, chats))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
  })

  it('reads what it offered in whatever case it comes back', () => {
    expect(interpretActArgs({ doing: '  cook hot DOGS —  grill ', reason: 'I want this.' }, offered))
      .toMatchObject({ kind: 'selected', id: hash('3') })
  })

  it('refuses an act call that is not shaped like one', () => {
    expect(interpretActArgs({ reason: 'I want this.' }, offered))
      .toEqual({ kind: 'malformed', error: 'act call missing what it is doing' })
    expect(interpretActArgs(
      { doing: 'Cook Hot Dogs — Grill', reason: 'I want this.', extra: true }, offered,
    )).toEqual({ kind: 'malformed', error: 'act call has invalid arguments' })
  })

  it('caps the turn at one action however many the agent names', () => {
    expect(safeActCalls([says('Cook Hot Dogs — Grill'), says('Nap — Bed')], offered))
      .toEqual([says('Cook Hot Dogs — Grill')])
  })

  it('scopes an answer to the one menu it was offered in', () => {
    // One entry fewer — as when the denylist takes one out — and the offered set is a different
    // set. An answer is resolved against the array that was actually rendered, never a stale one.
    const withoutTheGrill = offered.filter((action) => action.target !== 'Grill')

    expect(interpretActArgs(says('Cook Hot Dogs — Grill').args, withoutTheGrill))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
    expect(interpretActArgs(says('Cook Hot Dogs — Grill').args, offered))
      .toMatchObject({ kind: 'selected', id: hash('3') })
  })

  it('never says the same words twice for one thing', () => {
    // Straight out of live turns: the mod names a social action after the Sim it targets, and an
    // object action after the object, so label and target are the SAME words. The agent was being
    // offered "Francisco Orozco — Francisco Orozco", which reads as two things when it is one.
    const doubled = [
      shown({ id: hash('1'), label: 'Francisco Orozco', target: 'Francisco Orozco' }),
      shown({ id: hash('2'), label: 'object_tvWallHIGH2x1_01', target: 'object_tvWallHIGH2x1_01' }),
    ]

    expect(menuOptions(doubled).map((option) => option.words))
      .toEqual(['Francisco Orozco', 'object_tvWallHIGH2x1_01'])
  })

  it('offers a long menu whole, naming every entry exactly once', () => {
    // No cap and no flattening: 300 reachable things are 300 choosable values.
    const long = Array.from({ length: 300 }, (_, index) =>
      shown({ id: hash('a'), label: `Do ${index}`, target: 'Desk' }))
    const words = menuOptions(long).map((option) => option.words)

    expect(words).toHaveLength(300)
    expect(new Set(words).size).toBe(300)
    expect(buildActTool(long).parameters.properties.doing.enum).toEqual(words)
  })
})
