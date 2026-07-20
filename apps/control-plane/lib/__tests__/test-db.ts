/**
 * THE database the tests are allowed to write to.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * Every Postgres suite used to resolve its connection as:
 *
 *     process.env.SIMS4AI_TEST_DATABASE_URL ?? process.env.DATABASE_URL
 *
 * so on any machine that had only `DATABASE_URL` set — which is every developer machine, because
 * the app needs it — the tests wrote into the REAL database. They mostly cleaned up after
 * themselves, but "mostly" is the problem: `decide.test.ts` left `soul-test` and `soul-test-2` in
 * `sim.config` and 45 rows in `research.decision`, and those showed up in the control plane as
 * Sims the user had never created. Debugging your own product against data your test suite
 * invented is a genuinely bad hour.
 *
 * The fallback was added for a real reason — gating only on `SIMS4AI_TEST_DATABASE_URL` made the
 * whole Postgres suite skip in silence while reporting "tests pass". Both failure modes are
 * avoidable: require the variable, and FAIL rather than skip when it is missing. A red suite that
 * names the fix is fine. A green suite that ran nothing, or one that scribbles on the user's data,
 * is not.
 */
export function testDbUrl(): string {
  // `vitest.config.ts` has already replaced DATABASE_URL with the throwaway database for this
  // whole process, and refuses to start otherwise — so by the time any test runs, this IS the
  // test database. Reading the same variable the app reads is the point: a test that opens its
  // own connection and a test that imports the app's singleton must reach the same place, or the
  // second kind writes somewhere the first never checks.
  const url = process.env.DATABASE_URL
  if (url === undefined || url.trim() === '') {
    throw new Error('DATABASE_URL unset inside the test process — vitest.config.ts should have set it')
  }
  return url
}
