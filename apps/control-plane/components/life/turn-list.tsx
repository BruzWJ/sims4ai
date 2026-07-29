/**
 * L2 — the narrated chain. ONE id-ordered list, rendered PER OUTCOME TYPE.
 *
 *  - `act`      → the action + its dispatch verdict, with the Sim's own account as the primary line.
 *  - `drive`    → an autopilot chip and the bare act; NO quote block, because survival autopilot has
 *                 no authored reason and nothing synthetic is ever invented to fill it (ARCH §5).
 *  - `reflect`  → a link to the turn where it wrote memory.
 *  - suppressed → world-gates and platform refusals COLLAPSE when consecutive, into one expandable
 *                 chip ("14 suppressed turns — off_lot 9 · deduped 5"). Never hidden: a timeline
 *                 that dropped them would lie about how much the model was allowed to act.
 *
 * There used to be three tabs over this list (story / turns / ledger). They ran the SAME query and
 * differed only in chrome — "ledger" printed the outcome label as the headline, which is the string
 * its own badge already renders on the same row. The machinery they claimed to expose (latency,
 * per-attempt model accounting) lives where it is actually readable: the L3 turn panel.
 *
 * Rewind boundary rows are rendered inline, in place, and rows are NEVER re-sorted or re-coloured —
 * ordering is `decision.id` only, and every abandoned row carries a text badge, not colour alone.
 * The whole component is server-rendered; the collapse chips are native `<details>`, so expanding
 * one is free and needs no client JavaScript.
 *
 * ─── HEIGHT ────────────────────────────────────────────────────────────────
 * The list fills the height its column gives it (`h-full`) and scrolls INSIDE that box, so opening a
 * turn beside it never makes the page taller and never moves the list under the cursor. The pager
 * sits below the scroll area rather than inside it, so "load older" stays reachable without scrolling
 * to the end first — and when there is nothing to page it is not rendered at all, so the scroll box
 * takes the whole column and its bottom edge lines up exactly with the turn panel's.
 */
import Link from 'next/link'

import type { SegmentBoundary, TurnRow } from '../../lib/life'
import { Badge } from '../ui/badge'
import { simClock, ticksSpan } from './format'
import { DispatchStatusPill, OutcomeBadge, outcomeMeta } from './outcome'
import { lifeQueryHref, turnHref } from './routes'

interface TurnListProps {
  householdId: string
  simId: string
  /** Current searchParams, normalized to strings — the base for every pagination link. */
  params: Record<string, string | undefined>
  rows: TurnRow[]
  hasMore: boolean
  boundaries: SegmentBoundary[]
  /** The turn open in the panel beside this list, marked here so the two agree on what is selected. */
  selectedId?: string | null
}

export function TurnList({
  householdId, simId, params, rows, hasMore, boundaries, selectedId = null,
}: TurnListProps) {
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
      dim={dim}
      abandoned={isAbandoned(row.id)}
      selected={row.id === selectedId}
      href={turnHref(householdId, simId, params, row.id)}
    />
  )

  // Fold consecutive suppressed rows into one collapse chip; boundaries always break a run and
  // render in place. Expanding the chip shows every folded row — collapsed is never dropped.
  const items: React.ReactNode[] = []
  let buffer: TurnRow[] = []
  const flush = (keyHint: string) => {
    if (buffer.length === 0) return
    items.push(<CollapseChip key={`collapse-${keyHint}`} rows={buffer} renderRow={renderRow} />)
    buffer = []
  }
  for (const row of rows) {
    const boundary = boundaryById.get(row.id)
    if (outcomeMeta(row.outcome).suppressed && boundary === undefined) {
      buffer.push(row)
      continue
    }
    flush(row.id)
    items.push(renderRow(row, false))
    if (boundary !== undefined) items.push(<BoundaryRow key={`boundary-${boundary.id}`} boundary={boundary} />)
  }
  flush('tail')

  // Rows come back newest-first, so the LAST one is the oldest on screen and the anchor for the
  // next page. The pager row renders only when it has a link in it: an empty one still costs its
  // top margin, which would leave the list's bottom edge a few pixels above the panel's.
  const oldestId = rows.at(-1)?.id ?? null
  const olderCursor = hasMore && oldestId !== null ? oldestId : null
  const paged = params.cursor !== undefined
  const pager = paged || olderCursor !== null

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* `min-h-0` on both this and the parent is what lets the inner box actually scroll instead of
          stretching the column: a flex child's default `min-height:auto` refuses to shrink. */}
      <div className="min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto rounded-xl border">
        {items.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            No turns in this window.
          </p>
        ) : (
          items
        )}
      </div>

      {pager && (
        <div className="mt-3 flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs">
          {/* One-directional paging: "Newest" clears the cursor; browser Back returns to a newer
              page. The empty `span` holds the left slot so a lone "Load older" stays right-aligned. */}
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
          {olderCursor !== null && (
            <Link
              href={lifeQueryHref(householdId, simId, params, { cursor: olderCursor })}
              className="rounded-md border px-2.5 py-1 hover:bg-muted"
            >
              Load older ↓
            </Link>
          )}
        </div>
      )}
    </div>
  )
}

/* ─── one row, rendered per outcome type ────────────────────────────────────── */

function TurnRowItem({
  row,
  dim,
  abandoned,
  selected,
  href,
}: {
  row: TurnRow
  dim: boolean
  abandoned: boolean
  selected: boolean
  href: string
}) {
  const meta = outcomeMeta(row.outcome)
  // The Sim's own account is the primary line for a narrating beat; `drive` has none by design.
  const account = meta.narrates ? row.description : null
  const label = row.actionLabel ?? (row.eventType !== null ? `${row.eventType} event` : null)
  // Falls back to the outcome label only when the turn has neither an account nor an act to name.
  const primary = account ?? label ?? meta.label
  const clock = simClock(row.simDay, row.simHour)

  return (
    <Link
      href={href}
      prefetch={false}
      // `aria-current` and not colour alone: the selected row is a real navigational state, and the
      // left border is already spoken for by the abandoned-branch mark.
      aria-current={selected ? 'true' : undefined}
      className={[
        'grid grid-cols-[auto_1fr_auto] items-start gap-3 px-3 py-2 outline-none transition-colors',
        'border-l-2 focus-visible:bg-muted/40',
        selected ? 'bg-muted' : 'hover:bg-muted/40',
        abandoned ? 'border-l-destructive/40' : selected ? 'border-l-primary' : 'border-l-transparent',
        dim ? 'opacity-70' : '',
      ].join(' ')}
    >
      <div className="pt-0.5">
        <OutcomeBadge outcome={row.outcome} />
      </div>

      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={account !== null ? 'truncate text-sm text-foreground' : 'truncate text-sm font-medium'}>
            {account !== null ? <>“{primary}”</> : primary}
          </span>
          {row.status !== null && <DispatchStatusPill status={row.status} />}
          {abandoned && (
            <Badge variant="outline" className="border-dashed border-destructive/50 text-destructive" title="On a save-reloaded branch that was undone.">
              branch · abandoned
            </Badge>
          )}
        </div>

        {/* Secondary line — the act behind a quoted account, and the two signals worth reading at a
            glance. Timings and per-attempt accounting belong to the turn panel, not to a scan. */}
        <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
          {account !== null && label !== null && <span className="truncate">{label}</span>}
          {row.error !== null && <span className="truncate text-destructive">{row.error}</span>}
          {row.hasLlm && <span title="A model call backed this turn.">model</span>}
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
