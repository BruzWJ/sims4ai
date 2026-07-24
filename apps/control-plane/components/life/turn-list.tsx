/**
 * L2 — the narrated chain. One id-ordered list, three views over it, rendered PER OUTCOME TYPE.
 *
 *  - `act`      → the action + its dispatch verdict, with the Sim's own account as the primary line.
 *  - `drive`    → an autopilot chip and the bare act; NO quote block, because survival autopilot has
 *                 no authored reason and nothing synthetic is ever invented to fill it (ARCH §5).
 *  - `reflect`  → a link to the turn where it wrote memory.
 *  - suppressed → world-gates and platform refusals COLLAPSE when consecutive, into one expandable
 *                 chip ("14 suppressed turns — off_lot 9 · deduped 5"). Never hidden: a timeline
 *                 that dropped them would lie about how much the model was allowed to act.
 *
 * Rewind boundary rows are rendered inline, in place, and rows are NEVER re-sorted or re-coloured —
 * ordering is `decision.id` only, and every abandoned row carries a text badge, not colour alone.
 * The whole component is server-rendered; the collapse chips are native `<details>`, so expanding
 * one is free and needs no client JavaScript.
 */
import Link from 'next/link'

import type { SegmentBoundary, TurnRow } from '../../lib/life'
import { Badge } from '../ui/badge'
import { simClock, ticksSpan } from './format'
import { DispatchStatusPill, OutcomeBadge, outcomeMeta } from './outcome'
import { lifeQueryHref, turnHref } from './routes'

export type LifeView = 'story' | 'turns' | 'ledger'

export interface TurnListProps {
  householdId: string
  simId: string
  /** Current searchParams, normalized to strings — the base for every pagination link. */
  params: Record<string, string | undefined>
  view: LifeView
  rows: TurnRow[]
  hasMore: boolean
  boundaries: SegmentBoundary[]
}

export function TurnList({ householdId, simId, params, view, rows, hasMore, boundaries }: TurnListProps) {
  const boundaryById = new Map(boundaries.map((b) => [b.id, b]))

  const isAbandoned = (id: string): boolean => {
    const n = BigInt(id)
    for (const b of boundaries) {
      const surv = b.lastSurvivingId === null ? BigInt(-1) : BigInt(b.lastSurvivingId)
      if (surv < n && n < BigInt(b.id)) return true
    }
    return false
  }

  const renderRow = (row: TurnRow, dim: boolean) => (
    <TurnRowItem
      key={row.id}
      row={row}
      view={view}
      dim={dim}
      abandoned={isAbandoned(row.id)}
      href={turnHref(householdId, simId, row.id)}
    />
  )

  // Fold consecutive suppressed rows (STORY only) into one collapse chip; boundaries always break
  // a run and render in place. TURNS / LEDGER show every row.
  const items: React.ReactNode[] = []
  let buffer: TurnRow[] = []
  const flush = (keyHint: string) => {
    if (buffer.length === 0) return
    items.push(<CollapseChip key={`collapse-${keyHint}`} rows={buffer} renderRow={renderRow} />)
    buffer = []
  }
  for (const row of rows) {
    const boundary = boundaryById.get(row.id)
    if (view === 'story' && outcomeMeta(row.outcome).suppressed && boundary === undefined) {
      buffer.push(row)
      continue
    }
    flush(row.id)
    items.push(renderRow(row, false))
    if (boundary !== undefined) items.push(<BoundaryRow key={`boundary-${boundary.id}`} boundary={boundary} />)
  }
  flush('tail')

  const oldestId = rows.at(-1)?.id ?? null
  const paged = params.cursor !== undefined

  return (
    <div className="flex flex-col">
      <div className="divide-y divide-border/60 overflow-hidden rounded-xl border">
        {items.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            No turns in this window.
          </p>
        ) : (
          items
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
        {/* One-directional paging: "Newest" clears the cursor; browser Back returns to a newer page. */}
        {paged ? (
          <Link
            href={lifeQueryHref(householdId, simId, params, { cursor: null })}
            className="rounded-md border px-2.5 py-1 hover:bg-muted"
          >
            ↑ Newest
          </Link>
        ) : (
          <span />
        )}
        {hasMore && oldestId !== null && (
          <Link
            href={lifeQueryHref(householdId, simId, params, { cursor: oldestId })}
            className="rounded-md border px-2.5 py-1 hover:bg-muted"
          >
            Load older ↓
          </Link>
        )}
      </div>
    </div>
  )
}

/* ─── one row, rendered per outcome type ────────────────────────────────────── */

function TurnRowItem({
  row,
  view,
  dim,
  abandoned,
  href,
}: {
  row: TurnRow
  view: LifeView
  dim: boolean
  abandoned: boolean
  href: string
}) {
  const meta = outcomeMeta(row.outcome)
  // The Sim's own account is the primary line for a narrating beat; `drive` has none by design.
  const account = meta.narrates ? row.description : null
  const label = row.actionLabel ?? (row.eventType !== null ? `${row.eventType} event` : null)
  const ledger = view === 'ledger'
  const primary = ledger ? meta.label : (account ?? label ?? meta.label)
  const clock = simClock(row.simDay, row.simHour)

  return (
    <Link
      href={href}
      prefetch={false}
      className={[
        'grid grid-cols-[auto_1fr_auto] items-start gap-3 px-3 py-2 outline-none transition-colors',
        'border-l-2 hover:bg-muted/40 focus-visible:bg-muted/40',
        abandoned ? 'border-l-destructive/40' : 'border-l-transparent',
        dim ? 'opacity-70' : '',
      ].join(' ')}
    >
      <div className="pt-0.5">
        <OutcomeBadge outcome={row.outcome} />
      </div>

      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={account !== null && !ledger ? 'truncate text-sm text-foreground' : 'truncate text-sm font-medium'}>
            {account !== null && !ledger ? <>“{primary}”</> : primary}
          </span>
          {row.status !== null && <DispatchStatusPill status={row.status} />}
          {abandoned && (
            <Badge variant="outline" className="border-dashed border-destructive/50 text-destructive" title="On a save-reloaded branch that was undone.">
              branch · abandoned
            </Badge>
          )}
        </div>

        {/* Secondary machinery line. In STORY it stays quiet; TURNS / LEDGER surface more. */}
        <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
          {account !== null && label !== null && !ledger && <span className="truncate">{label}</span>}
          {row.error !== null && <span className="truncate text-destructive">{row.error}</span>}
          {(view !== 'story' || row.hasLlm) && row.hasLlm && (
            <span title="A model call backed this turn.">model</span>
          )}
          {view !== 'story' && row.latencyMs > 0 && <span>{Math.round(row.latencyMs)} ms</span>}
        </div>
      </div>

      <div className="text-right text-[11px] whitespace-nowrap text-muted-foreground">
        <div className="font-mono">#{row.id}</div>
        {clock !== null && <div>{clock}</div>}
      </div>
    </Link>
  )
}

/* ─── the consecutive-suppressed collapse chip (native details) ─────────────── */

function CollapseChip({
  rows,
  renderRow,
}: {
  rows: TurnRow[]
  renderRow: (row: TurnRow, dim: boolean) => React.ReactNode
}) {
  const counts = new Map<string, number>()
  for (const r of rows) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1)
  const summary = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([outcome, n]) => `${outcomeMeta(outcome).label} ${n}`)
    .join(' · ')

  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted/40">
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono tabular-nums">⟨ {rows.length} ⟩</span>
        <span className="min-w-0 truncate">
          {rows.length} suppressed {rows.length === 1 ? 'turn' : 'turns'} — {summary}
        </span>
        <span className="ml-auto text-[10px] tracking-wide uppercase group-open:hidden">expand</span>
        <span className="ml-auto hidden text-[10px] tracking-wide uppercase group-open:inline">collapse</span>
      </summary>
      <div className="flex flex-col divide-y divide-border/50 border-t bg-muted/20">
        {rows.map((r) => renderRow(r, true))}
      </div>
    </details>
  )
}

/* ─── the save-reload boundary, a full-width row in place ────────────────────── */

function BoundaryRow({ boundary }: { boundary: SegmentBoundary }) {
  const delta = BigInt(boundary.absTicks) - BigInt(boundary.prevTicks)
  const undoneFrom = boundary.lastSurvivingId === null
    ? 'the start'
    : `after #${boundary.lastSurvivingId}`
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-l-2 border-dashed border-destructive/50 bg-destructive/5 px-3 py-2 text-xs">
      <span className="font-medium text-destructive">↩ SAVE RELOADED</span>
      <span className="text-muted-foreground">
        sim clock jumped back {ticksSpan(delta)} ({boundary.prevTicks} → {boundary.absTicks} ticks)
      </span>
      <span className="text-muted-foreground">
        · turns {undoneFrom} through <span className="font-mono">#{boundary.prevId}</span> were undone
      </span>
    </div>
  )
}
