/**
 * Safety-gate parity tests. These assert the properties in docs/PORTING.md §F — the ones a
 * rewrite most plausibly loses.
 */
import { describe, expect, it } from 'vitest'
import {
  bestAction, countBlocked, isBlocked, needsPct, parseActions, rankActions, safeActCalls,
} from '../actions'

const act = (o: Partial<Parameters<typeof isBlocked>[0]> & { id: string }) => ({
  label: '', target: '', category: '', commodities: [], social: false, ...o,
})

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

  it('counts what was withheld', () => {
    const actions = [act({ id: 'a', label: 'Eat' }), act({ id: 'b', label: 'Reset Sim' })]
    expect(countBlocked(actions)).toBe(1)
  })
})

describe('safeActCalls — the gate on model output', () => {
  const menu = [act({ id: 'a1', label: 'Eat' })]

  it('keeps an id that was on the menu', () => {
    expect(safeActCalls([{ name: 'act', args: { action_id: 'a1' } }], menu)).toHaveLength(1)
  })

  it('DROPS an id that was never offered (hallucinated)', () => {
    expect(safeActCalls([{ name: 'act', args: { action_id: 'nope' } }], menu)).toHaveLength(0)
  })

  it('drops a blocked id even if the model names it', () => {
    // Shaping the menu is not enough — this is the layer that actually stops it.
    expect(safeActCalls([{ name: 'act', args: { action_id: 'blocked' } }], menu)).toHaveLength(0)
  })

  it('drops non-act tools', () => {
    expect(safeActCalls([{ name: 'delete_sim', args: { action_id: 'a1' } }], menu)).toHaveLength(0)
  })

  it('tolerates null/empty', () => {
    expect(safeActCalls(null, menu)).toEqual([])
  })

  /**
   * E4. A body does one thing at a time.
   *
   * Until this cap existed every valid act was dispatched, so a model returning three of them told
   * the Sim to cook, sleep and shower in one tick and let the game resolve the race — while
   * `research.decision` recorded only the first, so the table disagreed with what the game was
   * actually sent.
   */
  it('dispatches AT MOST ONE act, even when the model returns several valid ones', () => {
    const bigMenu = [
      act({ id: 'a1', label: 'Eat' }),
      act({ id: 'a2', label: 'Sleep' }),
      act({ id: 'a3', label: 'Shower' }),
    ]
    const calls = safeActCalls(
      [
        { name: 'act', args: { action_id: 'a1' } },
        { name: 'act', args: { action_id: 'a2' } },
        { name: 'act', args: { action_id: 'a3' } },
      ],
      bigMenu,
    )

    expect(calls).toHaveLength(1)
    // The FIRST one, not an arbitrary one — the Sim acts on its first impulse.
    expect(calls[0]?.args?.['action_id']).toBe('a1')
  })

  it('takes the first VALID act, skipping an invalid one that preceded it', () => {
    const bigMenu = [act({ id: 'a1', label: 'Eat' }), act({ id: 'a2', label: 'Sleep' })]
    const calls = safeActCalls(
      [
        { name: 'act', args: { action_id: 'hallucinated' } },
        { name: 'act', args: { action_id: 'a2' } },
      ],
      bigMenu,
    )

    // Arity is capped AFTER validity, never before — capping first would have yielded the
    // hallucinated call and then dropped the only real one, idling a Sim that did choose to act.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args?.['action_id']).toBe('a2')
  })
})

describe('needsPct tolerates what the game sends', () => {
  it('lowercases keys to match commodities', () => {
    expect(needsPct({ needs: { Hunger: 12, Energy: 80 } })).toEqual({ hunger: 12, energy: 80 })
  })
  it('does not throw on a malformed payload', () => {
    // A pack update making `needs` a list used to end an unattended run.
    expect(needsPct({ needs: ['hunger'] })).toEqual({})
    expect(needsPct(null)).toEqual({})
    expect(needsPct({ needs: { a: 'x' } })).toEqual({})
  })
})

describe('ranking and the drive layer', () => {
  const menu = [
    act({ id: 'eat', label: 'Eat', commodities: ['hunger'] }),
    act({ id: 'tv', label: 'Watch TV', commodities: ['fun'] }),
    act({ id: 'bad', label: 'Reset Sim' }),
  ]

  it('withholds blocked actions from the ranked menu', () => {
    const ranked = rankActions(menu, { needs: { hunger: 10, fun: 90 } })
    expect(ranked.map((a) => a.id)).not.toContain('bad')
  })

  it('a critical need hard-wins', () => {
    const ranked = rankActions(menu, { needs: { hunger: 10, fun: 90 } })
    expect(ranked[0]?.id).toBe('eat')
  })

  it('idles when nothing clears the threshold', () => {
    const top = bestAction(menu, { needs: { hunger: 99, fun: 99 } }, { threshold: 20 })
    expect(top).toBeNull()
  })

  it('damps novelty so the Sim does not loop', () => {
    const ctx = { needs: { hunger: 30, fun: 30 } }
    const withoutDamping = rankActions(menu, ctx)
    const withDamping = rankActions(menu, ctx, { recentIds: [withoutDamping[0]!.id] })
    expect(withDamping[0]?.id).not.toBe(withoutDamping[0]?.id)
  })
})

describe('parseActions', () => {
  it('drops malformed entries instead of throwing', () => {
    expect(parseActions([{ id: 'ok' }, { no_id: true }, null, 'nope'])).toHaveLength(1)
  })
  it('returns empty for non-arrays', () => {
    expect(parseActions(null)).toEqual([])
  })
})
