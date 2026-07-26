/**
 * The refusal envelope every `/api/control/*` route answers with.
 *
 * This is pinned because the shape is a contract with exactly one reader
 * (`components/sims/mutate.ts`), and the previous arrangement — eight hand-written copies in two
 * shapes — drifted without anything going red.
 */
import { describe, expect, it } from 'vitest'

import { fail, notSignedIn } from '../control-api'

describe('control refusal envelope', () => {
  it('always nests code and message under error', async () => {
    const response = fail(409, 'SIM_RUNNING', 'Stop the Sim first.')

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: { code: 'SIM_RUNNING', message: 'Stop the Sim first.' },
    })
  })

  it('omits hint and detail rather than emitting them as null', async () => {
    // A reader that must distinguish "absent" from "null" is a reader with a branch in it.
    const body = await fail(400, 'INVALID_REQUEST', 'No.').json() as { error: object }
    expect(Object.keys(body.error)).toEqual(['code', 'message'])
  })

  it('carries a hint and a machine-readable detail when given them', async () => {
    const response = fail(400, 'INVALID_SETTINGS', 'Invalid settings.', {
      hint: 'Fix the model field.',
      detail: { properties: { model: { errors: ['too long'] } } },
    })

    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'INVALID_SETTINGS',
        message: 'Invalid settings.',
        hint: 'Fix the model field.',
        detail: { properties: { model: { errors: ['too long'] } } },
      },
    })
  })

  it('applies route headers to refusals, not only to successes', () => {
    // A stale refusal must not outlive the key that fixed it.
    const response = fail(502, 'OPENROUTER_KEY_REJECTED', 'Rejected.', {
      headers: { 'cache-control': 'private, no-store' },
    })

    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('answers an absent session with the one refusal, in the one shape', async () => {
    const response = notSignedIn()

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Sign in first.' },
    })
  })
})

describe('the one refusal, everywhere', () => {
  it('keeps its shape when a route needs its own headers on refusals too', async () => {
    const response = notSignedIn({ 'cache-control': 'private, no-store' })

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Sign in first.' },
    })
  })
})
