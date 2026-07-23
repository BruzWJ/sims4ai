import { z } from 'zod'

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
