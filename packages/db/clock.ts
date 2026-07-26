/**
 * The game clock's fixed conversions, in absolute game ticks.
 *
 * A leaf on purpose: this module imports nothing, so the UI can read the same numbers the SQL
 * does without pulling the Postgres driver into a client bundle. One owner, because a drift
 * between the value the ledger buckets by and the value the timeline renders by would misdate
 * every entry rather than fail.
 */
export const SIM_DAY_TICKS = 2_160_000
export const SIM_HOUR_TICKS = 90_000
