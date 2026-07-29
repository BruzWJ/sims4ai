/**
 * The lived past, rebuilt as the conversation it actually was.
 *
 * The Sim's recorded sentence is what the SIM said, so it is an assistant turn. Replaying it as
 * narration inside the system prompt is what made the whole context read as a dossier about
 * someone else rather than a life the model is already living.
 */
import { describe, expect, it } from 'vitest'

import { lifeAsTurns, type LifeEntry } from '../recent-life'

const entry = (over: Partial<LifeEntry> = {}): LifeEntry => ({
  reason: null, actionLabel: null, status: null, causedBy: null, simDay: null, simHour: null,
  ...over,
})

describe('the past as turns', () => {
  it("gives the Sim's own sentence back to it as its own", () => {
    // The world prompts, the Sim answers. Both turns exist even when nothing is known about what
    // prompted it — see the collapse below for why the prompting turn cannot be omitted.
    expect(lifeAsTurns([entry({ reason: 'Want to read; the house is quiet.', status: 'acted' })]))
      .toEqual([
        { role: 'user', content: 'A while later.' },
        { role: 'assistant', content: 'Want to read; the house is quiet.' },
      ])
  })

  it('lets the world say what prompted it, and what came of it', () => {
    const turns = lifeAsTurns([entry({
      causedBy: 'Take a Shower',
      reason: 'Putting the kettle on before I do anything else.',
      actionLabel: 'Make Coffee',
      status: 'failed',
    })])
    expect(turns).toEqual([
      { role: 'user', content: 'You finished Take a Shower — what now?' },
      { role: 'assistant', content: 'Putting the kettle on before I do anything else.' },
      { role: 'user', content: 'Make Coffee did not work.' },
    ])
  })

  it('never puts a status code in the Sim\'s own mouth', () => {
    // It used to render as `I put the dish on [failed]` — the Sim narrating its own error code.
    const said = lifeAsTurns([entry({ reason: 'I put the dish on.', actionLabel: 'Cook', status: 'gone' })])
      .filter((t) => t.role === 'assistant')
    expect(said).toEqual([{ role: 'assistant', content: 'I put the dish on.' }])
    for (const turn of said) expect(turn.content).not.toMatch(/\[|\]/)
  })

  it('reports an autopilot act rather than inventing a reason for it', () => {
    // Reflex is visibly lighter than choice, and nothing synthetic is put in the Sim's voice.
    expect(lifeAsTurns([entry({ actionLabel: 'Take a Shower', status: 'acted' })]))
      .toEqual([{
        role: 'user', content: 'Without deciding to, you found yourself doing Take a Shower.',
      }])
  })

  it('never speaks a dispatch id as though it were a thing that happened', () => {
    // The resume path writes an opaque uuid into caused_by; it is machinery, not an event.
    expect(lifeAsTurns([entry({
      causedBy: '00000000-0000-4000-8000-000000000002',
      reason: 'Sitting with it.',
    })])).toEqual([
      { role: 'user', content: 'A while later.' },
      { role: 'assistant', content: 'Sitting with it.' },
    ])
  })

  it('drops a row that is neither a sentence nor a thing done', () => {
    expect(lifeAsTurns([entry(), entry({ reason: '   ' })])).toEqual([])
  })

  it('reads forward, oldest first, so it is a life and not a stack', () => {
    const turns = lifeAsTurns([
      entry({ reason: 'First.' }),
      entry({ reason: 'Second.' }),
      entry({ reason: 'Third.' }),
    ])
    expect(turns.filter((t) => t.role === 'assistant').map((t) => t.content))
      .toEqual(['First.', 'Second.', 'Third.'])
  })
})

describe('history survives the conversation it becomes', () => {
  it('never collapses to nothing when the causal chain is unknown', () => {
    // THE BUG: 24 remembered turns reached the model as ZERO. Every entry became an assistant
    // turn (caused_by is null in ordinary play), `conversation` merged them into one, and a
    // leading assistant turn is dropped — so the Sim's entire recent life vanished silently.
    const remembered = Array.from({ length: 24 }, (_, i) =>
      entry({ reason: `Sentence ${i}.`, status: 'acted' }))

    const turns = lifeAsTurns(remembered)

    expect(turns.filter((t) => t.role === 'assistant')).toHaveLength(24)
    expect(turns.filter((t) => t.role === 'user').length).toBeGreaterThan(0)
    // Strictly alternating, so nothing merges and nothing is shed.
    for (const [i, turn] of turns.entries()) {
      expect(turn.role).not.toBe(turns[i - 1]?.role)
    }
    expect(turns[0]?.role).toBe('user')
  })
})
