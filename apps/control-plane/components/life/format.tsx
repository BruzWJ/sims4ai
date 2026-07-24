/**
 * Presentational formatting for the life surface — the string, clock and money helpers every
 * timeline component shares, and nothing that reads the database.
 *
 * The one rule that shapes this file: every total the life queries return is an EXACT STRING
 * (int8 counts, numeric cost, bigint ids and ticks). Nothing here is allowed to route one of them
 * through JavaScript `Number` — that is precisely where a monitoring screen would become the first
 * place the experimental record rounds (ARCHITECTURE.md §7). Grouping and trimming are done with
 * string ops; tick arithmetic uses `BigInt`, which is lossless past 2^53.
 */
import * as React from 'react'

/**
 * One sim-day / sim-hour in absolute game ticks. Duplicated deliberately-local, as in life.ts.
 * Written as `BigInt(...)` rather than the `n` literal because tsconfig targets ES2017.
 */
export const SIM_DAY_TICKS = BigInt(2_160_000)
export const SIM_HOUR_TICKS = BigInt(90_000)

/** 0..6 weekday index, per `game_event.sim_day` / `decision.sim_day`. NEVER an ordering key. */
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/**
 * Insert thousands separators into the integer part of a decimal STRING, without ever parsing it.
 * Trailing zeros in a fractional part are significant to nobody but noisy to everyone, so `count`
 * (no dot) keeps every digit while `cost` (below) trims its fraction first.
 */
export function groupDigits(value: string): string {
  const neg = value.startsWith('-')
  const unsigned = neg ? value.slice(1) : value
  const dot = unsigned.indexOf('.')
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot)
  const fracPart = dot === -1 ? '' : unsigned.slice(dot)
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${neg ? '-' : ''}${grouped}${fracPart}`
}

/** Trim only FRACTIONAL trailing zeros (value-preserving); integer zeros are load-bearing. */
export function trimFractionZeros(value: string): string {
  const dot = value.indexOf('.')
  if (dot === -1) return value
  const frac = value.slice(dot + 1).replace(/0+$/, '')
  return frac === '' ? value.slice(0, dot) : `${value.slice(0, dot)}.${frac}`
}

/** A cost cell: `$1,234.56`, the fraction de-noised but never rounded. null → an em dash. */
export function costLabel(costUsd: string | null): string {
  if (costUsd === null) return '—'
  const trimmed = trimFractionZeros(costUsd)
  return `$${groupDigits(trimmed)}`
}

/** Descriptive sim clock for a row — `Thu 19:00`. Weekday wraps, so it never orders anything. */
export function simClock(simDay: number | null, simHour: number | null): string | null {
  if (simDay === null && simHour === null) return null
  const day = simDay !== null && simDay >= 0 && simDay <= 6 ? WEEKDAYS[simDay] : null
  const hour = simHour !== null ? `${String(simHour).padStart(2, '0')}:00` : null
  return [day, hour].filter(Boolean).join(' ') || null
}

/** A signed tick span rendered as `−3d 12h` / `+5h`, computed with BigInt so it is never lossy. */
export function ticksSpan(deltaTicks: bigint): string {
  const zero = BigInt(0)
  const sign = deltaTicks < zero ? '−' : '+'
  const abs = deltaTicks < zero ? -deltaTicks : deltaTicks
  const days = abs / SIM_DAY_TICKS
  const hours = (abs % SIM_DAY_TICKS) / SIM_HOUR_TICKS
  const parts: string[] = []
  if (days > zero) parts.push(`${days}d`)
  parts.push(`${hours}h`)
  return `${sign}${parts.join(' ')}`
}

/** `div(absTicks, one day)` as a plain number — the L0 calendar cell. Days stay well under 2^53. */
export function dayOrdinal(absTicks: string): string {
  return (BigInt(absTicks) / SIM_DAY_TICKS).toString()
}

/** A compact absolute UTC stamp — `2026-07-23 14:05 UTC`. Deterministic, hydration-safe. */
export function absoluteUtc(iso: string | null): string {
  if (iso === null) return '—'
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * Coarse "time ago", computed once at server render. A Server Component's HTML is never hydrated,
 * so there is no client/server mismatch to guard against (the way the roster's client `LastSeen`
 * must) — the label is simply as-of page load, with the exact stamp in the title.
 */
export function agoLabel(iso: string): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return iso
  const seconds = Math.round((Date.now() - at) / 1000)
  if (seconds < 0) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  return `${Math.floor(months / 12)}y ago`
}

/** Server component: a `<time>` showing "3m ago" with the exact UTC instant in its title. */
export function TimeAgo({ iso, className }: { iso: string | null; className?: string }) {
  if (iso === null) return <span className={className}>—</span>
  return (
    <time dateTime={iso} title={absoluteUtc(iso)} className={className}>
      {agoLabel(iso)}
    </time>
  )
}
