/**
 * L0 — the life grid masthead. One cell per sim-day, laid out in id order, coloured by the day's
 * modal outcome. A rewind APPENDS a new block after a divider rather than recolouring, because
 * sim-day 42 legitimately exists on more than one branch. Clicking a day sets the active id window
 * (`?from=&to=`), which drives the minimap and the row list below. Days inside a segment's lived
 * range that have no turns render as explicit empty cells — the "was awake for 6 of 30 sim-days"
 * gap made visible. Large empty stretches collapse to a compact spacer so the masthead stays bounded.
 */
import Link from 'next/link'

import type { LifeGridDay } from '../../lib/life'
import { outcomeCellClass } from './outcome'
import { lifeQueryHref } from './routes'

/** Fill runs of empty days up to this many; anything longer becomes a "· N empty days ·" spacer. */
const MAX_EMPTY_FILL = 14

export function LifeGrid({
  householdId,
  simId,
  params,
  days,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  days: LifeGridDay[]
}) {
  if (days.length === 0) return null

  // Group into segments in first-seen order; the query already returns days ordered by min(id).
  const segments: { segment: string; days: LifeGridDay[] }[] = []
  for (const day of days) {
    const last = segments.at(-1)
    if (last !== undefined && last.segment === day.segment) last.days.push(day)
    else segments.push({ segment: day.segment, days: [day] })
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">Life grid</h2>
        <span className="text-[11px] text-muted-foreground">one cell per sim-day · click to zoom</span>
      </div>

      <div className="flex flex-col gap-3">
        {segments.map(({ segment, days: segDays }, i) => (
          <div key={segment} className="flex flex-col gap-1.5">
            {i > 0 && (
              <div className="flex items-center gap-2 text-[11px] text-destructive">
                <span className="font-medium">↩ branch {segment}</span>
                <span className="h-px flex-1 bg-destructive/30" />
                <span className="text-muted-foreground">save reloaded — a new block, not a recolour</span>
              </div>
            )}
            <SegmentCells householdId={householdId} simId={simId} params={params} days={segDays} />
          </div>
        ))}
      </div>
    </div>
  )
}

function SegmentCells({
  householdId,
  simId,
  params,
  days,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  days: LifeGridDay[]
}) {
  const cells: React.ReactNode[] = []
  let prevDay: number | null = null

  for (const day of days) {
    const ord = Number(day.dayOrd)
    if (prevDay !== null) {
      const gap = ord - prevDay - 1
      if (gap > 0 && gap <= MAX_EMPTY_FILL) {
        for (let g = 0; g < gap; g += 1) {
          cells.push(<EmptyCell key={`e-${prevDay + 1 + g}`} dayOrd={prevDay + 1 + g} />)
        }
      } else if (gap > MAX_EMPTY_FILL) {
        cells.push(
          <span key={`gap-${ord}`} className="self-center px-1 text-[10px] text-muted-foreground">
            · {gap} empty days ·
          </span>,
        )
      }
    }
    cells.push(
      <Link
        key={`d-${day.segment}-${day.dayOrd}`}
        href={lifeQueryHref(householdId, simId, params, {
          from: day.minId, to: day.maxId, cursor: null, dir: null,
        })}
        prefetch={false}
        title={`day ${day.dayOrd} · ${day.turns} turns · ${day.acts} acts · mostly ${day.modalOutcome}`}
        className={`size-4 rounded-[3px] outline-none ring-offset-1 ring-offset-card hover:ring-2 hover:ring-ring/60 focus-visible:ring-2 focus-visible:ring-ring/60 ${outcomeCellClass(day.modalOutcome)}`}
      />,
    )
    prevDay = ord
  }

  return <div className="flex flex-wrap gap-1">{cells}</div>
}

function EmptyCell({ dayOrd }: { dayOrd: number }) {
  return (
    <span
      title={`day ${dayOrd} · 0 turns`}
      className="size-4 rounded-[3px] border border-dashed border-border bg-muted/30"
    />
  )
}
