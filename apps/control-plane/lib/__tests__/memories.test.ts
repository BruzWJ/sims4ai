/**
 * Selecting and formatting the Sim's memory for a prompt.
 *
 * The ordinary-turn view is the compressed older past: the last 2 PRIOR stages + the current
 * stage's period notes. These pure tests pin the selection so a Sim never shows a future the save
 * undid, nor a stage it is still living, nor more than two stages back.
 */
import { describe, expect, it } from 'vitest'

import { currentStageView, formatMemories, loadMemories, type MemoryRow } from '../memories'
import type { MemoryStage } from '../life-stage'

const stage = (s: MemoryStage, body: string, absTicks: number): MemoryRow =>
  ({ kind: 'stage', stage: s, body, period: null, absTicks })
const period = (s: MemoryStage, n: number, body: string, absTicks: number): MemoryRow =>
  ({ kind: 'period', stage: s, body, period: n, absTicks })

it('rejects an unknown stored kind instead of mapping it to period', async () => {
  const db = {
    execute: async () => [{
      kind: 'weekly', stage: 'adult', body: 'ambiguous', period: 1, abs_ticks: 1,
    }],
  } as unknown as Parameters<typeof loadMemories>[0]

  await expect(loadMemories(db, { playerId: 'p', simId: 's' }))
    .rejects.toThrow('invalid sim.memory kind: weekly')
})

it('rejects incomplete or alternate stored memory shapes', async () => {
  const load = (row: Record<string, unknown>) => loadMemories(
    { execute: async () => [row] } as unknown as Parameters<typeof loadMemories>[0],
    { playerId: 'p', simId: 's' },
  )
  await expect(load({
    kind: 'period', stage: 'grownup', body: 'ambiguous', period: 1, abs_ticks: 1,
  }))
    .rejects.toThrow('invalid sim.memory stage: grownup')
  await expect(load({
    kind: 'period', stage: 'adult', body: 'ambiguous', period: null, abs_ticks: 1,
  }))
    .rejects.toThrow('invalid period memory period: null')
  await expect(load({
    kind: 'stage', stage: 'adult', body: 'ambiguous', period: null, abs_ticks: null,
  }))
    .rejects.toThrow('invalid sim.memory abs_ticks: null')
})

describe('formatMemories', () => {
  it('renders stages autobiographically and periods with their number', () => {
    const out = formatMemories([stage('child', 'I grew up by the water.', 1), period('teen', 5, 'Failed a test.', 2)])
    expect(out).toContain('When you were a child: I grew up by the water.')
    expect(out).toContain('[period 5] Failed a test.')
  })
  it('drops empty bodies', () => {
    expect(formatMemories([period('teen', 5, '   ', 1)])).toBe('')
  })
})

describe('currentStageView', () => {
  const rows: MemoryRow[] = [
    stage('infant', 'baby days', 1),
    stage('toddler', 'toddler days', 2),
    stage('child', 'child days', 3),
    period('teen', 10, 'this teen period', 100),
    period('teen', 11, 'a later period the reload undid', 999),
  ]

  it('carries the last 2 prior stages + current-stage periods, oldest first', () => {
    const view = currentStageView(rows, 3, 500)
    const bodies = view.map((r) => r.body)
    expect(bodies).toEqual(['toddler days', 'child days', 'this teen period'])
  })

  it('excludes a period from a future the reload undid (absTicks > upTo)', () => {
    const view = currentStageView(rows, 3, 500)
    expect(view.map((r) => r.body)).not.toContain('a later period the reload undid')
  })

  it('shows no memories for an unreadable age', () => {
    expect(currentStageView(rows, null, 999)).toEqual([])
  })

  it('never shows the current stage as a stage-summary — only its period notes', () => {
    const withCurrentStageRow = [...rows, stage('teen', 'should not appear yet', 200)]
    const view = currentStageView(withCurrentStageRow, 3, 9999)
    expect(view.map((r) => r.body)).not.toContain('should not appear yet')
  })
})
