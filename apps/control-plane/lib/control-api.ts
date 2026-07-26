/**
 * The one refusal envelope for `/api/control/*`.
 *
 * Every refusal on this surface is `{ error: { code, message, hint?, detail? } }` — a
 * machine-readable `code`, a sentence written to be shown to a person, an optional `hint` naming
 * the next step, and optional `detail` for machine-readable specifics (a Zod tree).
 *
 * There is exactly one shape because the UI reads refusals through a single path
 * (`components/sims/mutate.ts`); a second shape would either render as `[object Object]` or force
 * that reader to carry a fallback for both, and a reader that tolerates two shapes is one that
 * stops noticing when either is wrong.
 *
 * Successes use `Response.json` directly — the platform already owns that, and three routes had
 * each rewritten it locally.
 *
 * This module holds no session or database logic on purpose: it must stay importable from every
 * route without dragging one route's dependencies into another's.
 */
export interface ControlError {
  error: { code: string; message: string; hint?: string; detail?: unknown }
}

interface FailOptions {
  /** The next step a person can take, shown beneath the message. */
  hint?: string
  /** Machine-readable specifics. Never prose — that is what `message` is for. */
  detail?: unknown
  /** Response headers this route needs on refusals too, e.g. `cache-control`. */
  headers?: Record<string, string>
}

export function fail(
  status: number, code: string, message: string, options: FailOptions = {},
): Response {
  const error: ControlError['error'] = { code, message }
  if (options.hint !== undefined) error.hint = options.hint
  if (options.detail !== undefined) error.detail = options.detail
  return options.headers === undefined
    ? Response.json({ error }, { status })
    : Response.json({ error }, { status, headers: options.headers })
}

/**
 * The one refusal for a request that carries no session.
 *
 * Every `/api/control/*` handler opens with this exact check, so it is spelled once: eight
 * hand-written copies had already drifted into two different body shapes and three different
 * sentences for the identical condition.
 */
export const notSignedIn = (headers?: Record<string, string>): Response =>
  fail(401, 'UNAUTHENTICATED', 'Sign in first.', headers === undefined ? {} : { headers })
