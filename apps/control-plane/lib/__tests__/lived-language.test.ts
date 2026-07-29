/**
 * The lived-language transforms, pinned against the inputs that actually break them.
 *
 * These exist because the previous renderer had a table-shaped assumption baked in: `needTag`
 * hardcoded 20/40/70, and `humanizeEnum` lowercased before splitting. Both look fine on the
 * fixture and both are wrong on real data — a Sim with a configured `comfort_need`, and any
 * camelCase motive key, which the wire schema (`z.record(z.string(), z.number())`) permits.
 */
import { describe, expect, it } from 'vitest'

import {
  countWord, feltMoney, feltMotives, humanizeIdentifier, identifierWords, joinWords,
  motivePressure,
} from '../lived-language'

describe('identifiers a pack invented', () => {
  it.each([
    ['vampire_power', 'Vampire Power'],
    ['ENERGY', 'Energy'],
    ['scouts_progress', 'Scouts Progress'],
    ['Age.YOUNGADULT', 'Young Adult'],
    // The one the old humanizer destroyed: lowercasing first mashes the camel boundary.
    ['VampirePower', 'Vampire Power'],
    ['commodityBuffObjectSeatingComfort', 'Commodity Buff Object Seating Comfort'],
  ])('reads %s as %s', (raw, expected) => {
    expect(humanizeIdentifier(raw)).toBe(expected)
  })

  it('never invents words for something it cannot read', () => {
    expect(identifierWords('___')).toEqual([])
    expect(humanizeIdentifier('___')).toBe('')
  })
})

describe('what the body is saying', () => {
  // The Sim's OWN thresholds, not the renderer's. These are the defaults the drive scorer uses.
  const critical = 20
  const comfort = 55

  it('says nothing at all about a motive that is not asking for anything', () => {
    // A person does not think "bladder: okay". Silence here is the whole register change.
    expect(feltMotives({ bladder: 90, fun: 70, hygiene: 55 }, critical, comfort)).toEqual([])
  })

  it('agrees with the drive scorer exactly at both boundaries', () => {
    // scoreDynamicAction uses `level < critical` and `level < comfort`; the prose must not
    // disagree with the urgency the survival fallback is already acting on.
    expect(motivePressure(19, critical, comfort)).toBe(0)
    expect(motivePressure(20, critical, comfort)).not.toBe(0)
    expect(motivePressure(54, critical, comfort)).not.toBe(3)
    expect(motivePressure(55, critical, comfort)).toBe(3)
  })

  it('follows the Sim, not a constant, when the thresholds are configured', () => {
    // The exact divergence that existed: at comfort 80, a motive at 60 is genuinely wanting
    // something. The old hardcoded 70 called it "okay".
    expect(feltMotives({ social: 60 }, 20, 80)).not.toEqual([])
    expect(feltMotives({ social: 60 }, 20, 55)).toEqual([])
  })

  it('speaks loudest first and never prints a number', () => {
    const lines = feltMotives(
      { hunger: 5, hygiene: 30, social: 48, energy: 99 }, critical, comfort,
    )
    expect(lines[0]).toBe('Hunger is loud enough that you cannot think past it.')
    expect(lines.join(' ')).toContain('Hygiene')
    expect(lines.join(' ')).toContain('Social')
    expect(lines.join(' ')).not.toContain('Energy')      // silent: it is not asking for anything
    expect(lines.join(' ')).not.toMatch(/\d/)            // no meter readings reach the Sim
  })

  it('carries a motive nobody has ever seen without naming it in code', () => {
    expect(feltMotives({ vampire_power: 12 }, critical, comfort))
      .toEqual(['Vampire Power is loud enough that you cannot think past it.'])
  })

  it('survives a key the mod mangled into a stub, and merges a collision', () => {
    expect(feltMotives({ s: 3 }, critical, comfort))
      .toEqual(['Something in you is loud enough that you cannot think past it.'])
    // Two keys, one topic: it speaks once, at its loudest reading.
    const merged = feltMotives({ vampire_power: 40, VampirePower: 5 }, critical, comfort)
    expect(merged).toEqual(['Vampire Power is loud enough that you cannot think past it.'])
  })

  it('ignores a value the wire let through that is not a number', () => {
    expect(feltMotives({ broken: Number.NaN, hunger: 5 }, critical, comfort))
      .toEqual(['Hunger is loud enough that you cannot think past it.'])
  })
})

describe('counts and money as a person says them', () => {
  it('floors a float level rather than reading it out', () => {
    // career.level and skills are z.number().finite() — floats, not ints.
    expect(countWord(4.0)).toBe('four')
    expect(countWord(4.7)).toBe('four')
    expect(countWord(0)).toBe('no')
    expect(countWord(14)).toBe('14')
  })

  it('knows roughly what it has, and never prints the currency glyph', () => {
    expect(feltMoney(0)).toBe('You have nothing left to spend.')
    expect(feltMoney(-5)).toBe('You have nothing left to spend.')
    expect(feltMoney(1800)).toContain('1,800')
    for (const funds of [0, 12, 1800, 250000]) expect(feltMoney(funds)).not.toContain('§')
  })

  it('lists things the way a person lists them', () => {
    expect(joinWords(['Sofa'])).toBe('Sofa')
    expect(joinWords(['Sofa', 'Tv'])).toBe('Sofa and Tv')
    expect(joinWords(['Sofa', 'Tv', 'Lamp'])).toBe('Sofa, Tv and Lamp')
  })
})
