/**
 * The boundary between a Sim's server-side configuration and the browser.
 *
 * `SimConfig` carries things the browser must never receive — `userId` is a tenancy fact, `params`
 * is arbitrary jsonb, and the admitted-capture / memory-cursor columns are the event path's
 * bookkeeping. `simSettings()` is the one narrowing every page goes through before handing a Sim to
 * a Client Component, so what crosses into the RSC payload is a decision made here rather than
 * whatever a page happened to spread.
 *
 * It is a PLAIN module on purpose. A `'use client'` module's exports reach a Server Component as
 * client references, not as functions — the narrowing has to live somewhere both sides can call.
 */
import type { SimConfig, SimStatus } from '../../lib/control'

/** Exactly what the configure dialog reads, and what the start/stop control needs to decide. */
export interface SimSettings {
  playerId: string
  simId: string
  simName: string | null
  status: SimStatus
  provider: string | null
  model: string | null
  /** Decimal STRING, never a float — ARCHITECTURE.md §7. Money does not survive binary rounding. */
  budgetUsd: string | null
  minResponseIntervalSimMin: number | null
  memoryFlushIntervalDays: number
  soulReflectionIntervalDays: number
}

/** Field-by-field on purpose: a spread would leak every column `SimConfig` grows later. */
export function simSettings(config: SimConfig): SimSettings {
  return {
    playerId: config.playerId,
    simId: config.simId,
    simName: config.simName,
    status: config.status,
    provider: config.provider,
    model: config.model,
    budgetUsd: config.budgetUsd,
    minResponseIntervalSimMin: config.minResponseIntervalSimMin,
    memoryFlushIntervalDays: config.memoryFlushIntervalDays,
    soulReflectionIntervalDays: config.soulReflectionIntervalDays,
  }
}

/** How a Sim is named in a toast or a dialog title — the id pair only when it has no name yet. */
export const simLabel = (sim: Pick<SimSettings, 'simName' | 'playerId' | 'simId'>): string =>
  sim.simName ?? `${sim.playerId}/${sim.simId}`
