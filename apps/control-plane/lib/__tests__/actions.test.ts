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
  menuRefs,
  offeredActions,
  prepareAvailableActions,
  safeActCalls,
} from '../actions'
import type { ActionDescriptor } from '../action-descriptor'
import {
  bestAction,
  dynamicActionSchema,
  prepareDynamicActions,
} from '../dynamic-actions'
import type { DynamicAction } from '../dynamic-actions'
import { lifeActionSchema, prepareLifeActions } from '../life-actions'
import { CLAIM_REWARD, EAT, SELL_APPLE, menuHeadings } from './game-event.fixture'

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

  it('keeps dynamic ranking and life projection inside their owners', () => {
    const dynamic = prepareDynamicActions([
      act({ id: 'tv', label: 'Watch TV', commodities: ['fun'] }),
      act({ id: 'eat', label: 'Eat', commodities: ['hunger'] }),
    ], { hunger: 5, fun: 90 }, {})
    const life = prepareLifeActions([SELL_APPLE, CLAIM_REWARD])

    expect(dynamic.map((action) => action.id)).toEqual(['eat', 'tv'])
    expect(life.map((action) => action.id)).toEqual([SELL_APPLE.id, CLAIM_REWARD.id])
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
    expect(lifeActionSchema.safeParse({
      id: 'b'.repeat(64), label: 'Sell', target: 'Inventory', category: 'inventory',
    }).success).toBe(false)
  })

  it('keeps owner contracts in separate wire branches without public owner metadata', () => {
    const state = availableActionsSchema.parse({
      dynamic: { entries: [EAT], health: READY },
      life: { entries: [SELL_APPLE, CLAIM_REWARD], health: READY },
    })
    expect(state.dynamic.entries[0]).not.toHaveProperty('owner')
    expect(state.life.entries[0]).not.toHaveProperty('owner')
    expect(dynamicActionSchema.safeParse(SELL_APPLE).success).toBe(false)
    expect(lifeActionSchema.safeParse(EAT).success).toBe(false)
  })

  it('combines only neutral projections without applying dynamic policy to life actions', () => {
    const prepared = prepareAvailableActions({
      dynamic: {
        entries: [{ ...EAT, label: 'Reset Sim' }],
        health: READY,
      },
      life: {
        entries: [SELL_APPLE],
        health: READY,
      },
    }, { hunger: 0 }, {}, [])

    expect(prepared.actions).toEqual([{
      id: SELL_APPLE.id,
      label: SELL_APPLE.label,
      target: SELL_APPLE.target,
      source: 'life',
      group: SELL_APPLE.category,
    }])
    expect(prepared.fallback).toBeNull()
    expect(prepared.blocked).toBe(1)
  })

  it('keeps one owner usable when the other owner is unavailable', () => {
    const prepared = prepareAvailableActions({
      dynamic: {
        entries: [],
        health: { status: 'unavailable', reasons: ['dynamic scan failed'] },
      },
      life: {
        entries: [CLAIM_REWARD],
        health: READY,
      },
    }, {}, {}, [])

    expect(prepared.actions).toEqual([{
      id: CLAIM_REWARD.id,
      label: CLAIM_REWARD.label,
      target: CLAIM_REWARD.target,
      source: 'life',
      group: CLAIM_REWARD.category,
    }])
    expect(prepared.health).toBe('partial')
    expect(prepared.unavailableReasons).toEqual(['dynamic scan failed'])
  })

  it('renders its own unavailable health even when its menu is empty', () => {
    expect(formatActionMenu([], combinedActionHealth(
      { status: 'unavailable', reasons: ['action_snapshot_failed'] },
      { status: 'unavailable', reasons: ['action_snapshot_failed'] },
    ))).toBe('\nYour immediate choices are unavailable right now.')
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
    // The section named the object, so its lines do not pay to name it again.
    expect(formatActionMenu(menu, 'ready')).toContain('\nGrill\n[a3] Cook Hot Dogs\n[a4] Turn Off\n')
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

  it('shows an action the game gave no category under the surface it came from', () => {
    const text = formatActionMenu(menu, 'ready')
    expect(text).toContain('\n[a1] Chat — Bella\n')
    expect(text.indexOf('[a1]')).toBeGreaterThan(text.indexOf('PHONE — '))
    expect(text.indexOf('[a1]')).toBeLessThan(text.indexOf('HERE — '))
  })

  it('orders the surfaces the same way every time, and mutates nothing', () => {
    const scrambled = [
      shown({ id: 'l1', label: 'Claim Potion', target: 'Rewards', source: 'life', group: 'rewards' }),
      shown({ id: 'g1', label: 'Go to Kitchen', target: 'Kitchen', source: 'go' }),
      shown({ id: 'h1', label: 'Grab a Plate', target: 'Fridge' }),
      shown({ id: 'c1', label: 'Read', target: 'Book', source: 'carrying' }),
      shown({ id: 'p1', label: 'Chat', target: 'Bella', source: 'phone' }),
    ]
    const asGiven = [...scrambled]

    expect(groupActions(scrambled).map((group) => group.source))
      .toEqual(['phone', 'carrying', 'here', 'go', 'life'])
    expect(groupActions(scrambled)).toEqual(groupActions([...scrambled]))
    expect(scrambled).toEqual(asGiven)
  })

  it('still closes on the one call the agent is allowed to make, and on the pair it needs', () => {
    expect(formatActionMenu(menu, 'ready'))
      .toContain('\nPick ONE with act(action_id=…, label=…) copied from its line, '
        + 'or do nothing if none fits.')
  })

  it('screens the game\'s own category with every rule, not only the substring one', () => {
    // Every label below is innocent; only the category gives each one away. All four screens read
    // it, and the mod now sends a resolved PATH where it once sent a single leaf — so the words a
    // rule has to see can sit anywhere along it.
    const prepared = prepareAvailableActions({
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
      life: { entries: [], health: READY },
    }, {}, {}, ['woohoo'])
    const menu = formatActionMenu(prepared.actions, prepared.health)

    expect(prepared.actions.map((action) => action.id)).toEqual(['ok'])
    expect(prepared.blocked).toBe(4)
    // Grouping gave the category a second way onto the page: it is heading text now.
    for (const trace of ['Set It', 'cheat_object', 'Bless', 'kill', 'Tease', 'wicked',
      'Serenade', 'woohoo']) expect(menu).not.toContain(trace)
  })

  it('reads a recorded menu back for the panel without losing the game category', () => {
    expect(offeredActions({
      dynamic: { entries: [{ ...EAT, category: 'appliance / fridge' }] },
      life: { entries: [SELL_APPLE] },
    })).toEqual([
      { id: EAT.id, label: EAT.label, target: 'Fridge', source: 'here', group: 'appliance / fridge' },
      { id: SELL_APPLE.id, label: SELL_APPLE.label, target: 'Inventory', source: 'life', group: 'inventory' },
    ])
  })

  it('reads a menu recorded before the mod named its surface', () => {
    expect(offeredActions({ dynamic: { entries: [{ id: 'old', label: 'Nap' }] }, life: null }))
      .toEqual([{ id: 'old', label: 'Nap', target: '', source: 'dynamic', group: '' }])
    expect(groupActions(offeredActions({ dynamic: { entries: [{ id: 'old' }] } }))[0]?.heading)
      .toBe('DYNAMIC')
  })

  it('writes every heading in the menu through the same grouping the panel renders', () => {
    const headings = menuHeadings(formatActionMenu(menu, 'ready'))
    expect(headings).toEqual(groupActions(menu).flatMap((group) => [
      group.heading,
      ...group.sections.map((section) => section.heading).filter((heading) => heading !== ''),
    ]))
    expect(headings.length).toBe(7)
  })
})

/**
 * The §9 gate, on the reference the menu printed rather than the id the record keeps.
 *
 * Its strength was never that a 64-hex id is unguessable — it is that the answer is resolved
 * against THE SAME array that was rendered. A set of references is exactly as closed as a set of
 * hashes. What a two-character reference DOES change is where a slip lands: on a live neighbour
 * rather than nowhere at all, which is what the echoed label closes back up.
 */
describe('the reference the agent answers with', () => {
  const hash = (seed: string): string => seed.repeat(64)
  // Interleaved, like the game hands them over — so a reference minted in THIS order is caught.
  const offered = [
    shown({ id: hash('3'), label: 'Cook Hot Dogs', target: 'Grill', group: 'grill' }),
    shown({ id: hash('1'), label: 'Check Calendar', target: 'Phone', source: 'phone' }),
    shown({ id: hash('5'), label: 'Nap', target: 'Bed' }),
    shown({ id: hash('2'), label: 'Chat', target: 'Bella', source: 'phone' }),
    shown({ id: hash('4'), label: 'Turn Off', target: 'Grill', group: 'grill' }),
  ]
  /** What a model that read the menu sends back: the pair on one line, and why it wants it. */
  const pair = (ref: string, label: string) =>
    ({ name: 'act', args: { action_id: ref, label, reason: 'I want this.' } })

  it('prints a two-character reference where the line used to carry an id', () => {
    const printed = formatActionMenu(offered, 'ready')
      .split('\n').filter((line) => line.startsWith('['))

    expect(printed.map((line) => line.slice(1, line.indexOf(']')))).toEqual([
      'a0', 'a1', 'a2', 'a3', 'a4',
    ])
    expect(menuRefs(offered).map((entry) => entry.action.label))
      .toEqual(['Check Calendar', 'Chat', 'Cook Hot Dogs', 'Turn Off', 'Nap'])
  })

  it('never puts the durable id in front of the agent, on the line or in the tool', () => {
    const read = formatActionMenu(offered, 'ready') + JSON.stringify(buildActTool(offered))

    for (const action of offered) expect(read).not.toContain(action.id)
  })

  it('offers exactly the references it printed, and asks for the label beside one', () => {
    const tool = buildActTool(offered)

    expect(tool.parameters.properties.action_id.enum).toEqual(menuRefs(offered).map((e) => e.ref))
    expect(tool.parameters.required).toEqual(['action_id', 'label', 'reason'])
  })

  it('refuses a reference that was not on the menu it was given', () => {
    expect(interpretActArgs(pair('b7', 'Check Calendar').args, offered))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
    expect(safeActCalls([pair('b7', 'Check Calendar')], offered)).toEqual([])
  })

  it('refuses a reference whose label was printed on another line', () => {
    // Both are live, adjacent, and on the same object: exactly the slip a short reference risks.
    expect(interpretActArgs(pair('a2', 'Turn Off').args, offered))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
    expect(interpretActArgs(pair('a2', 'Cook Hot Dogs').args, offered))
      .toEqual({ kind: 'selected', id: hash('3'), label: 'Cook Hot Dogs', reason: 'I want this.' })
  })

  it('takes back exactly what it printed, on every line of the menu', () => {
    // What the tool asks for is what the gate accepts. A line that reads "Chat — Bella" and a gate
    // that only knows "Chat" disagree about what an honest answer looks like.
    for (const line of formatActionMenu(offered, 'ready').split('\n')) {
      if (!line.startsWith('[')) continue
      const words = line.slice(line.indexOf('] ') + 2)

      expect(interpretActArgs(pair(line.slice(1, line.indexOf(']')), words).args, offered))
        .toMatchObject({ kind: 'selected' })
    }
  })

  it('refuses a slip onto a neighbour that happens to share its label', () => {
    // The commonest menu there is: one label, once per person it can reach. This is the whole
    // reason a two-character reference needs an echo at all — both of these are live.
    const chats = [
      shown({ id: hash('1'), label: 'Chat', target: 'Bella', source: 'phone' }),
      shown({ id: hash('2'), label: 'Chat', target: 'Cassandra', source: 'phone' }),
    ]
    expect(formatActionMenu(chats, 'ready'))
      .toContain('\n[a0] Chat — Bella\n[a1] Chat — Cassandra\n')

    expect(interpretActArgs(pair('a1', 'Chat — Cassandra').args, chats))
      .toMatchObject({ kind: 'selected', id: hash('2') })
    // The slip the reference risks, and the label alone cannot see: a1 meant for a0.
    expect(interpretActArgs(pair('a1', 'Chat — Bella').args, chats))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
    expect(interpretActArgs(pair('a1', 'Chat').args, chats))
      .toEqual({ kind: 'rejected', reason: 'I want this.' })
  })

  it('reads the echo as printed, in whatever case it comes back', () => {
    expect(interpretActArgs(
      { action_id: 'a2', label: '  cook hot DOGS ', reason: 'I want this.' },
      offered,
    )).toMatchObject({ kind: 'selected', id: hash('3') })
  })

  it('insists on the echo rather than acting on the reference alone', () => {
    expect(interpretActArgs({ action_id: 'a2', reason: 'I want this.' }, offered))
      .toEqual({ kind: 'malformed', error: 'act call missing the label it read' })
    expect(interpretActArgs(
      { action_id: 'a2', label: 'Cook Hot Dogs', reason: 'I want this.', extra: true },
      offered,
    )).toEqual({ kind: 'malformed', error: 'act call has invalid arguments' })
  })

  it('caps the turn at one action however many the agent names', () => {
    expect(safeActCalls([pair('a2', 'Cook Hot Dogs'), pair('a4', 'Nap')], offered))
      .toEqual([pair('a2', 'Cook Hot Dogs')])
  })

  it('scopes a reference to the one menu it was printed in', () => {
    // One line fewer — as when the denylist takes an entry out — and every later line renumbers.
    const withoutTheCalendar = offered.filter((action) => action.label !== 'Check Calendar')

    expect(menuRefs(withoutTheCalendar)[0]).toMatchObject({ ref: 'a0', action: { label: 'Chat' } })
    expect(interpretActArgs(pair('a0', 'Chat — Bella').args, withoutTheCalendar))
      .toMatchObject({ kind: 'selected', id: hash('2') })
    // The same pair against the menu it was NOT printed in resolves to nothing: `a0` is the
    // calendar there, and the echo is what notices.
    expect(interpretActArgs(pair('a0', 'Chat — Bella').args, offered))
      .toMatchObject({ kind: 'rejected' })
  })

  it('numbers a menu longer than the alphabet without ever repeating itself', () => {
    const long = Array.from({ length: 300 }, (_, index) =>
      shown({ id: hash('a'), label: `Do ${index}`, target: 'Desk' }))
    const refs = menuRefs(long).map((entry) => entry.ref)

    expect(new Set(refs).size).toBe(300)
    expect(refs.slice(0, 260).every((ref) => ref.length === 2)).toBe(true)
    expect(refs[0]).toBe('a0')
    expect(refs[259]).toBe('z9')
    expect(refs[260]).toBe('aa0')
    // Stable within the one menu: the enum, the line and the gate all mint it the same way.
    expect(menuRefs(long).map((entry) => entry.ref)).toEqual(refs)
  })
})
