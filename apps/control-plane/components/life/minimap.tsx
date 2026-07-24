/**
 * L1 — the minimap strip. ~600 stacked bars, bucketed by ORDINAL id (never sim time: after a reload
 * two branches share a tick range and a tick histogram would sum them into one bar). Boundary ticks
 * (rewinds) and memory-write ticks are overlaid at their id position. Server-rendered and static —
 * drag-to-zoom is a later, separate client concern; this already orients a many-thousand-row life.
 *
 * Counts arrive as exact strings; they are converted to numbers ONLY to compute pixel heights, which
 * are inherently approximate. No parsed count is ever shown as an authoritative total.
 */
import type { MemoriesView, MinimapBucket, SegmentBoundary } from '../../lib/life'
import { outcomeCellClass } from './outcome'

/** Mirror Postgres `width_bucket(id, lo, hi+1, n)` so an overlay tick lands in the right column. */
function bucketOf(id: string, minId: string, maxId: string, buckets: number): number {
  const lo = BigInt(minId)
  const hi = BigInt(maxId) + BigInt(1)
  const n = BigInt(id)
  if (n < lo || n >= hi || hi <= lo) return -1
  return Number(((n - lo) * BigInt(buckets)) / (hi - lo)) + 1
}

export function Minimap({
  buckets,
  range,
  bucketCount = 600,
  boundaries,
  memories,
}: {
  buckets: MinimapBucket[]
  range: { minId: string; maxId: string }
  bucketCount?: number
  boundaries: SegmentBoundary[]
  memories: MemoriesView
}) {
  if (buckets.length === 0) return null

  // bucket → stacked outcome segments, plus the per-bucket total and the global max for scaling.
  const byBucket = new Map<number, { outcome: string; count: number }[]>()
  let maxBucket = 1
  let maxTotal = 1
  for (const b of buckets) {
    const idx = Number(b.bucket)
    const segs = byBucket.get(idx) ?? []
    segs.push({ outcome: b.outcome, count: Number(b.count) })
    byBucket.set(idx, segs)
    if (idx > maxBucket) maxBucket = idx
  }
  for (const segs of byBucket.values()) {
    const total = segs.reduce((n, s) => n + s.count, 0)
    if (total > maxTotal) maxTotal = total
  }

  const columns: React.ReactNode[] = []
  for (let i = 1; i <= maxBucket; i += 1) {
    const segs = byBucket.get(i)
    if (segs === undefined) {
      columns.push(<span key={i} className="flex-1" />)
      continue
    }
    // Strongest outcome first from the bottom so `act` anchors the bar.
    segs.sort((a, b) => b.count - a.count)
    const total = segs.reduce((n, s) => n + s.count, 0)
    columns.push(
      <span
        key={i}
        className="flex flex-1 flex-col justify-end"
        style={{ height: `${Math.max(6, (total / maxTotal) * 100)}%` }}
        title={segs.map((s) => `${s.outcome} ${s.count}`).join(' · ')}
      >
        {segs.map((s) => (
          <span
            key={s.outcome}
            className={outcomeCellClass(s.outcome)}
            style={{ height: `${(s.count / total) * 100}%` }}
          />
        ))}
      </span>,
    )
  }

  const overlays: { pct: number; kind: 'boundary' | 'memory'; title: string }[] = []
  for (const b of boundaries) {
    const idx = bucketOf(b.id, range.minId, range.maxId, bucketCount)
    if (idx > 0) overlays.push({ pct: ((idx - 0.5) / maxBucket) * 100, kind: 'boundary', title: `save reload at #${b.id}` })
  }
  for (const m of memories.rows) {
    const idx = bucketOf(m.anchorId, range.minId, range.maxId, bucketCount)
    if (idx > 0) overlays.push({ pct: ((idx - 0.5) / maxBucket) * 100, kind: 'memory', title: `${m.kind} memory after #${m.anchorId}` })
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">Minimap</h2>
        <Legend />
      </div>
      <div className="relative">
        <div className="flex h-16 items-end gap-px">{columns}</div>
        {overlays.map((o, i) => (
          <span
            key={i}
            title={o.title}
            style={{ left: `${o.pct}%` }}
            className={
              o.kind === 'boundary'
                ? 'pointer-events-none absolute top-0 h-16 w-px bg-destructive/70'
                : 'pointer-events-none absolute -top-1 h-2 w-px bg-primary'
            }
          />
        ))}
      </div>
      <div className="flex justify-between font-mono text-[10px] text-muted-foreground">
        <span>#{range.minId}</span>
        <span>ordinal id →</span>
        <span>#{range.maxId}</span>
      </div>
    </div>
  )
}

function Legend() {
  const items: [string, string][] = [
    ['act', 'acted'],
    ['drive', 'autopilot'],
    ['reflect', 'reflected'],
    ['off_lot', 'world-gated'],
    ['budget', 'refused'],
    ['error', 'error'],
  ]
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-muted-foreground">
      {items.map(([outcome, label]) => (
        <span key={outcome} className="flex items-center gap-1">
          <span className={`size-2 rounded-[2px] ${outcomeCellClass(outcome)}`} />
          {label}
        </span>
      ))}
    </div>
  )
}
