import { defineConfig } from 'vitest/config'

// Vitest does not read `.env`, and the Postgres suites SKIP themselves when DATABASE_URL is
// missing — so a clean shell reported "213 passed" with 26 tests silently not run. That is the
// same shape of failure that once hid every `configureSim` test and let a real persistence bug
// ship behind it. One loader, shared with next.config and drizzle.config.
import { loadRootEnv } from '../../load-env.mjs'

loadRootEnv()

/**
 * ─── THE TEST PROCESS CANNOT SEE THE REAL DATABASE ──────────────────────────
 *
 * Inside these tests `DATABASE_URL` IS the throwaway database. It is swapped here, once, before
 * any test module is imported.
 *
 * Doing it per-file was not enough and shipped a bug: the suites that opened their own `postgres()`
 * connection honoured `SIMS4AI_TEST_DATABASE_URL`, but several tests reach for the app's own
 * singleton (`await import('packages/db/index')`), and that reads `DATABASE_URL` — so those writes
 * landed in the real database no matter what the test file believed. That is how `soul-test` and
 * `soul-test-2` appeared in the control plane as Sims the user never created, and how 45 orphan
 * rows accumulated in `research.decision`.
 *
 * Swapping the variable itself means there is no second connection string to get wrong: every
 * client in the process, however it is constructed, resolves to the test database.
 */
const testUrl = process.env.SIMS4AI_TEST_DATABASE_URL
if (testUrl === undefined || testUrl.trim() === '') {
  throw new Error(
    'SIMS4AI_TEST_DATABASE_URL is not set. The suite will NOT fall back to DATABASE_URL — that is ' +
    'how test fixtures ended up in the real database. Run `bun run db:test:reset`.',
  )
}
if (testUrl === process.env.DATABASE_URL) {
  throw new Error(
    'SIMS4AI_TEST_DATABASE_URL points at the SAME database as DATABASE_URL. The suite inserts and ' +
    'deletes freely; point it at a throwaway database (`bun run db:test:reset`).',
  )
}
process.env.DATABASE_URL = testUrl

// No aliases. Every import is a plain relative path, so a module has exactly one identity —
// which is also why the db package and the app agree on types instead of resolving it twice.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/__tests__/**/*.test.ts'],

    /**
     * ONE FILE AT A TIME.
     *
     * Several test files talk to the SAME PostgreSQL database — there is one, by design. Vitest
     * runs files in parallel by default, so those files interleaved against shared tables: a
     * fixture inserted its rows, another file's teardown ran, and the first file's query came
     * back empty.
     *
     * It presented as flakiness rather than as failure — the same suite reported 1, then 6, then
     * 1 failures across consecutive runs, naming different tests each time. That is the worst
     * possible signal, because "just run it again" makes it go away and the suite goes back to
     * looking trustworthy.
     *
     * The alternative is a schema or a database per worker, which is real infrastructure for a
     * suite that finishes in two seconds. Serial is the honest trade.
     */
    fileParallelism: false,
  },
})
