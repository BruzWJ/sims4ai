/**
 * Safety-gate tests. These assert the properties in docs/ARCHITECTURE.md §3/§9 — the ones a
 * rewrite most plausibly loses.
 */
import { describe, expect, it } from 'vitest'
import {
  availableActionsSchema,
  combinedActionHealth,
  formatActionMenu,
  prepareAvailableActions,
} from '../actions'
import {
  bestAction,
  dynamicActionSchema,
  isBlocked,
  prepareDynamicActions,
} from '../dynamic-actions'
import { lifeActionSchema, prepareLifeActions } from '../life-actions'
import { CLAIM_REWARD, EAT, SELL_APPLE } from './game-event.fixture'

const act = (o: Partial<Parameters<typeof isBlocked>[0]> & { id: string }) => ({
  label: '', target: '', category: '', commodities: [], ...o,
})
const READY = { status: 'ready' as const, reasons: [] }

describe('safety denylist', () => {
  it.each([
    ['Die by Fire', ''], ['Reset Sim', ''], ['Delete Object', ''],
    ['motherlode', ''], ['Age Up', ''], ['Resurrect', ''],
    ['WickedWhims Settings', ''], ['MCCommand Center', ''], ['TestingCheatsTrue', ''],
    ['Innocent Label', 'Debugging'], ['Another', 'cheat'], ['Third', 'admin'],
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
    const prepared = prepareDynamicActions(
      menu,
      { hunger: 10, fun: 90 },
      {},
      [],
    )
    expect(prepared.actions[0]?.id).toBe('eat')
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
    const first = prepareDynamicActions(menu, needs, {}, []).actions
    const next = prepareDynamicActions(
      menu,
      needs,
      { recentIds: [first[0]!.id] },
      [],
    ).actions
    expect(next[0]?.id).not.toBe(first[0]?.id)
  })

  it('keeps dynamic ranking and life projection inside their owners', () => {
    const dynamic = prepareDynamicActions([
      act({ id: 'tv', label: 'Watch TV', commodities: ['fun'] }),
      act({ id: 'eat', label: 'Eat', commodities: ['hunger'] }),
    ], { hunger: 5, fun: 90 }, {}, []).actions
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
