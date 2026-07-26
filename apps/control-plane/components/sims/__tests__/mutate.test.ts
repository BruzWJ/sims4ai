/**
 * `mutate` is the ONLY reader of the `/api/control/*` refusal envelope, so this file is where
 * the envelope and its reader are held together. They used to disagree: the routes emitted two
 * different shapes — `{ error: 'text' }` and `{ error: { code, message } }` — and this reader
 * stringified whichever arrived, so one whole family of refusals was one route away from
 * reaching a person as `[object Object]`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fail } from '../../../lib/control-api'
import { mutate } from '../mutate'

const SIM = { playerId: 'p-1', simId: 's-1' }

const answers = (response: Response): void => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('control refusal envelope', () => {
  it('surfaces the sentence the server wrote for a person', async () => {
    answers(fail(409, 'MODEL_REQUIRED', 'Pick a model before starting this Sim.'))

    await expect(mutate(SIM, 'POST', { action: 'start' }))
      .rejects.toThrow('Pick a model before starting this Sim.')
  })

  it('never renders a refusal as [object Object]', async () => {
    // The exact regression: an envelope carrying a nested object, read by something that
    // stringified it. Whatever this reader does, it must never produce that.
    answers(fail(400, 'INVALID_SETTINGS', 'Invalid settings.', {
      detail: { properties: { model: { errors: ['too long'] } } },
    }))

    await expect(mutate(SIM, 'PATCH', { model: 'x' }))
      .rejects.toThrow(/^Invalid settings\.$/)
  })

  it('falls back to the status when a response carries no envelope at all', async () => {
    answers(new Response('<html>gateway timeout</html>', { status: 504 }))

    await expect(mutate(SIM, 'POST', { action: 'stop' }))
      .rejects.toThrow('request failed (504)')
  })

  it('resolves quietly on success and never reads a body it was not given', async () => {
    answers(new Response(null, { status: 200 }))

    await expect(mutate(SIM, 'POST', { action: 'stop' })).resolves.toBeUndefined()
  })

  it('encodes ids so a Sim whose id contains a slash cannot address another route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await mutate({ playerId: 'p/1', simId: 's 1' }, 'PATCH', {})

    expect(fetchMock.mock.calls[0]?.[0])
      .toBe('/api/control/sims/p%2F1/s%201')
  })
})
