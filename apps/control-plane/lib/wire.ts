import { z } from 'zod'

import {
  nullableAbsTicksSchema,
  nullableSimTimeSchema,
  nullableWeekdaySchema,
  type SimClock,
} from './sim-clock'

export const wirePlayerIdSchema = z.string().regex(/^player-[0-9a-f]{32}$/)
export const wireSimIdSchema = z.string().regex(/^[1-9]\d*$/)
export const wireUuidSchema = z.string().uuid().refine(
  (value) => value === value.toLowerCase(),
  'must be a canonical lowercase UUID',
)
const MAX_CAPTURE_SEQUENCE = '9223372036854775807'
export const wireCaptureSequenceSchema = z.string().regex(/^[1-9]\d*$/).refine(
  (value) =>
    value.length < MAX_CAPTURE_SEQUENCE.length ||
    (value.length === MAX_CAPTURE_SEQUENCE.length && value <= MAX_CAPTURE_SEQUENCE),
  'must fit signed 64-bit storage',
)
export const wireCaptureIdentitySchema = z.strictObject({
  capture_session_id: wireUuidSchema,
  capture_sequence: wireCaptureSequenceSchema,
})

export const wireScopeSchema = z.strictObject({
  player_id: wirePlayerIdSchema,
  sim_id: wireSimIdSchema,
})

export const worldClockSchema = z.strictObject({
  day: nullableWeekdaySchema,
  sim_time: nullableSimTimeSchema,
  abs_ticks: nullableAbsTicksSchema,
  game_speed: z.number().finite(),
  build_mode: z.boolean(),
  household_funds: z.number().finite().nullable(),
})

const aspirationSchema = z.strictObject({
  name: z.string(),
  milestone: z.string().nullable(),
  progress: z.number().finite().min(0).max(1).nullable(),
  complete: z.boolean(),
})
const aspirationOptionSchema = z.strictObject({
  aspiration: z.string(),
  label: z.string(),
  category: z.string().nullable(),
})

/** The one current live-state contract emitted by the mod on every decision surface. */
export const simContextSchema = z.strictObject({
  sim_name: z.string(),
  sim_id: wireSimIdSchema,
  age: z.string(),
  mood: z.strictObject({ name: z.string(), intensity: z.number().int() }),
  needs: z.record(z.string(), z.number().finite()),
  traits: z.array(z.string()),
  aspiration: aspirationSchema.nullable(),
  aspiration_reward_points: z.number().int().nonnegative(),
  aspiration_options: z.array(aspirationOptionSchema),
  preferences: z.strictObject({ likes: z.array(z.string()), dislikes: z.array(z.string()) }),
  skills: z.record(z.string(), z.number().finite()),
  relationships: z.array(z.strictObject({
    name: z.string(), friendship: z.number().finite(), romance: z.number().finite(),
  })),
  career: z.strictObject({ name: z.string(), level: z.number().finite() }).nullable(),
  inventory: z.array(z.strictObject({
    name: z.string(), count: z.number().int().nonnegative(), value: z.number().int(),
  })),
  location: z.strictObject({
    current: z.string().nullable(),
    map: z.array(z.strictObject({ name: z.string(), notable: z.array(z.string()) })),
  }),
  calendar: z.array(z.strictObject({ name: z.string(), starts_at: z.string().optional() })),
  weather: z.string().nullable(),
  clubs: z.array(z.strictObject({ name: z.string(), gathering: z.boolean() })),
  current_action: z.string(),
  queued_actions: z.array(z.string()),
  on_lot: z.boolean(),
  is_idle: z.boolean(),
  at_work: z.boolean(),
  serviced_commodities: z.array(z.string()),
  world: worldClockSchema,
})
export const idleSimContextSchema = simContextSchema.extend({ is_idle: z.literal(true) })

export type WireScope = z.infer<typeof wireScopeSchema>
export type SimContext = z.infer<typeof simContextSchema>
export type WorldClock = z.infer<typeof worldClockSchema>

/** Derive the only internal clock from the canonical live context. */
export function simClockFromContext(context: SimContext): SimClock {
  const time = context.world.sim_time
  return {
    simDay: context.world.day,
    simHour: time === null ? null : Number.parseInt(time.slice(0, 2), 10),
    absTicks: context.world.abs_ticks,
  }
}
