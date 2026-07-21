/**
 * Selecting and formatting the Sim's memory for a prompt.
 *
 * The ordinary-turn view is the compressed older past: the last 2 PRIOR stages + the current
 * stage's weeklies. These pure tests pin the selection so a Sim never shows a future the save
 * undid, nor a stage it is still living, nor more than two stages back.
 */
import { describe, expect, it } from 'vitest'

import { currentStageView, formatMemories, type MemoryRow } from '../memories'

const stage = (s: string, body: string, absTicks: number): MemoryRow =>
  ({ kind: 'stage', stage: s, body, simWeek: null, absTicks })
const weekly = (s: string, wk: number, body: string, absTicks: number): MemoryRow =>
  ({ kind: 'weekly', stage: s, body, simWeek: wk, absTicks })

describe('formatMemories', () => {
  it('renders stages autobiographically and weeks with their number', () => {
    const out = formatMemories([stage('child', 'I grew up by the water.', 1), weekly('teen', 5, 'Failed a test.', 2)])
    expect(out).toContain('When you were a child: I grew up by the water.')
    expect(out).toContain('[week 5] Failed a test.')
  })
  it('drops empty bodies', () => {
    expect(formatMemories([weekly('teen', 5, '   ', 1)])).toBe('')
  })
})

describe('currentStageView', () => {
  const rows: MemoryRow[] = [
    stage('infant', 'baby days', 1),
    stage('toddler', 'toddler days', 2),
    stage('child', 'child days', 3),
    weekly('teen', 10, 'this teen week', 100),
    weekly('teen', 11, 'a later week the reload undid', 999),
  ]

  it('carries the last 2 prior stages + current-stage weeklies, oldest first', () => {
    // currentOrdinal = teen (3): prior stages toddler+child (not infant — only last 2), teen weeklies.
    const view = currentStageView(rows, 3, 500)
    const bodies = view.map((r) => r.body)
    expect(bodies).toEqual(['toddler days', 'child days', 'this teen week'])
  })

  it('excludes a weekly from a future the reload undid (absTicks > upTo)', () => {
    const view = currentStageView(rows, 3, 500)
    expect(view.map((r) => r.body)).not.toContain('a later week the reload undid')
  })

  it('shows no memories for an unreadable age', () => {
    expect(currentStageView(rows, null, 999)).toEqual([])
  })

  it('never shows the current stage as a stage-summary — only its weeklies', () => {
    const withCurrentStageRow = [...rows, stage('teen', 'should not appear yet', 200)]
    const view = currentStageView(withCurrentStageRow, 3, 9999)
    expect(view.map((r) => r.body)).not.toContain('should not appear yet')
  })
})
