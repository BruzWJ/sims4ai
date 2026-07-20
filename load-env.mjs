/**
 * THE `.env` loader. One file knows where `.env` lives; everything else imports this.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * `.env` sits at the repo root, because every command is run from there. But nothing finds it by
 * default from a subdirectory:
 *
 *   - **Next.js** reads `.env` relative to ITS OWN directory (`apps/control-plane/`), not the
 *     workspace root. So `bun run dev` from a clean shell crashed on the first page render with
 *     "DATABASE_URL is not set" — the root `.env` was simply invisible to it.
 *   - **drizzle-kit** does not read `.env` at all.
 *   - **vitest** does not either, and worse, its Postgres suites *skip themselves* when the
 *     variable is missing, so the suite reported "213 passed" with 26 tests silently not run.
 *
 * Each of those had grown its own copy of this parsing, or was missing one. Three tools, two
 * duplicate loaders and one hole is precisely how the hole stays open: whoever fixes it fixes
 * their own copy.
 *
 * ─── PRECEDENCE ─────────────────────────────────────────────────────────────
 * A variable already in the environment ALWAYS wins. `DATABASE_URL=… bun run test` must
 * point the suite where you say, and a hosted deployment injects real values that a stray `.env`
 * must never override.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))

/** @returns {string[]} the names actually applied, so a caller can report what it picked up. */
export function loadRootEnv() {
  const applied = []
  let raw
  try {
    raw = readFileSync(resolve(ROOT, '.env'), 'utf8')
  } catch {
    // No `.env` is legitimate — a fresh clone, or CI passing real variables directly. Callers
    // degrade on their own terms: the server throws a message naming this file, the test suite
    // skips its database tests and says so.
    return applied
  }

  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const eq = text.indexOf('=')
    if (eq === -1) continue
    const key = text.slice(0, eq).trim()
    if (key === '' || process.env[key] !== undefined) continue
    // Strip one layer of matched quotes; anything else is taken literally, including `#`, which
    // is legal inside a value and would be lost to a naive comment strip.
    process.env[key] = text.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
    applied.push(key)
  }
  return applied
}


