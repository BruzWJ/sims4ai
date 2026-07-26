import { z } from 'zod'

/**
 * EA's shipped clock, decompiled from `date_and_time.pyc` (Python 3.7, magic 420d0d0a):
 * `TICKS_PER_REAL_WORLD_SECOND = 1000` and `REAL_MILLISECONDS_PER_SIM_SECOND = 25`, so one sim
 * second is 25 ticks and one sim minute is 1,500 — cross-checked against live rows
 * (~90,000 ticks/sim-hour) and the life grid's 2,160,000-tick day. At normal speed a sim minute
 * lasts ~1.5 real seconds.
 */
export const TICKS_PER_SIM_MINUTE = 1500

export const nullableWeekdaySchema = z.number().int().min(0).max(6).nullable()
export const nullableSimHourSchema = z.number().int().min(0).max(23).nullable()
export const nullableAbsTicksSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable()
export const nullableSimTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable()

/** The one persisted/current Sim clock shape used by parked turns and research facts. */
export const simClockSchema = z.object({
  simDay: nullableWeekdaySchema,
  simHour: nullableSimHourSchema,
  absTicks: nullableAbsTicksSchema,
}).strict()
export type SimClock = z.infer<typeof simClockSchema>
