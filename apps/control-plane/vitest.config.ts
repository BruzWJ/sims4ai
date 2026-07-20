import { defineConfig } from 'vitest/config'

// Vitest does not read `.env`, and the Postgres suites SKIP themselves when DATABASE_URL is
// missing — so a clean shell reported "213 passed" with 26 tests silently not run. That is the
// same shape of failure that once hid every `configureSim` test and let a real persistence bug
// ship behind it. One loader, shared with next.config and drizzle.config.
import { loadRootEnv } from '../../load-env.mjs'

loadRootEnv()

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
