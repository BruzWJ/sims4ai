/**
 * Parsing the game's reported age into a life-stage ordinal.
 *
 * This is the regression guard for a real latent bug: the mod sends `str(sim_info.age)` =
 * "Age.TEEN", and the server had never parsed it — stage logic built on a bare "Teen" would have
 * silently never fired. It also guards the enum-order trap (INFANT=128 > ELDER=64) by pinning the
 * sequential ordinals rather than the raw enum values.
 */
import { describe, expect, it } from 'vitest'

import { memoryStageLabel, memoryStageOrdinal, TEEN_ORDINAL } from '../life-stage'

describe('memoryStageOrdinal', () => {
  it('parses the enum repr the mod actually sends', () => {
    expect(memoryStageOrdinal('Age.TEEN')).toBe(3)
    expect(memoryStageOrdinal('Age.YOUNGADULT')).toBe(4) // one word, no underscore
    expect(memoryStageOrdinal('Age.ADULT')).toBe(5)
    expect(memoryStageOrdinal('Age.ELDER')).toBe(6)
  })

  it('collapses baby and infant into one stage', () => {
    expect(memoryStageOrdinal('Age.BABY')).toBe(0)
    expect(memoryStageOrdinal('Age.INFANT')).toBe(0)
  })

  it('orders stages by life sequence, NOT the raw enum ints', () => {
    // The trap: INFANT=128 > ELDER=64 as raw enum values. Ordinals must be monotonic with life.
    expect(memoryStageOrdinal('Age.INFANT')! < memoryStageOrdinal('Age.ELDER')!).toBe(true)
    expect(memoryStageOrdinal('Age.CHILD')! < memoryStageOrdinal('Age.TEEN')!).toBe(true)
  })

  it('accepts the bare form older code and mocks use', () => {
    expect(memoryStageOrdinal('Adult')).toBe(5)
    expect(memoryStageOrdinal('teen')).toBe(3)
  })

  it('returns null for anything unrecognised, never a guess', () => {
    // An unknown age must not be mistaken for infancy and fire a spurious stage summary.
    expect(memoryStageOrdinal('Age.Unknown')).toBeNull()
    expect(memoryStageOrdinal('')).toBeNull()
    expect(memoryStageOrdinal(undefined)).toBeNull()
    expect(memoryStageOrdinal(5)).toBeNull()
  })

  it('teen is the aspiration gate', () => {
    expect(memoryStageOrdinal('Age.TEEN')).toBe(TEEN_ORDINAL)
    expect(memoryStageOrdinal('Age.CHILD')! < TEEN_ORDINAL).toBe(true)
  })
})

describe('memoryStageLabel', () => {
  it('round-trips ordinal to name', () => {
    expect(memoryStageLabel(0)).toBe('infant')
    expect(memoryStageLabel(3)).toBe('teen')
    expect(memoryStageLabel(6)).toBe('elder')
    expect(memoryStageLabel(7)).toBeNull()
    expect(memoryStageLabel(-1)).toBeNull()
  })
})
