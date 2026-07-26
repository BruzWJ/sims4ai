/**
 * The memory rail: the current soul, then every period / stage / soul summary the Sim wrote, each
 * anchored into decision-id space by its reflection job's `input_end_decision_id` — "after this
 * turn, the Sim wrote this down." Bodies are NOT here: `memory.body` is a large column only the turn
 * route may load, so the rail is a structural index whose rows link to the turn they were written
 * after. Superseded (rewound) rows are de-emphasised and struck through, never hidden — a soul the
 * Sim held and then lost is the single most interesting object in the record.
 */
import Link from 'next/link'

import type { MemoriesView, MemoryRow } from '../../lib/life'
import { Badge } from '../ui/badge'
import { turnHref } from './routes'

const KIND: Record<string, { label: string; variant: 'default' | 'secondary' | 'outline' }> = {
  soul: { label: 'soul', variant: 'default' },
  period: { label: 'period', variant: 'secondary' },
  stage: { label: 'stage', variant: 'outline' },
}

export function MemoryRail({
  householdId,
  simId,
  params,
  memories,
}: {
  householdId: string
  simId: string
  /** Current searchParams — an anchor link carries them so it lands on the turns tab in place. */
  params: Record<string, string | undefined>
  memories: MemoriesView
}) {
  const current = memories.rows.find((r) => r.id === memories.currentSoulId) ?? null
  // Anchor-ordered ascending from the query; newest self-authorship first for the rail.
  const ordered = [...memories.rows].reverse()

  return (
    <aside className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-medium">Memory</h2>
        <span className="text-[11px] text-muted-foreground">{memories.rows.length} written</span>
      </div>

      <div className="rounded-lg border bg-card p-3">
        <div className="mb-1 text-[11px] tracking-wide text-muted-foreground uppercase">Current soul</div>
        {current === null ? (
          <p className="text-xs text-muted-foreground italic">
            Nothing yet — this Sim has not written a soul.
          </p>
        ) : (
          <div className="flex flex-col gap-1 text-xs">
            <span className="text-foreground">
              held as of the {current.stage} stage
            </span>
            {current.anchorId === '0' ? (
              <span className="font-mono text-muted-foreground">written before the first turn</span>
            ) : (
              <Link
                href={anchorHref(householdId, simId, params, current.anchorId)}
                prefetch={false}
                className="font-mono text-muted-foreground hover:text-foreground hover:underline"
              >
                written after turn #{current.anchorId} →
              </Link>
            )}
          </div>
        )}
      </div>

      {ordered.length > 0 && (
        <ol className="flex flex-col gap-1.5">
          {ordered.map((m) => (
            <MemoryItem key={m.id} householdId={householdId} simId={simId} params={params} memory={m} isCurrent={m.id === memories.currentSoulId} />
          ))}
        </ol>
      )}

      <p className="text-[11px] text-muted-foreground">
        Bodies open in the turn panel — the rail is the index of what was written, and when.
      </p>
    </aside>
  )
}

/**
 * An anchor is almost never inside the day the list happens to be zoomed to, so jumping to one
 * CLEARS the window and the page cursor. Landing on a filtered list that cannot contain the turn
 * you just asked for would read as a broken link.
 */
const anchorHref = (
  householdId: string,
  simId: string,
  params: Record<string, string | undefined>,
  anchorId: string,
): string =>
  turnHref(householdId, simId, params, anchorId, { from: null, to: null, cursor: null })

function MemoryItem({
  householdId,
  simId,
  params,
  memory,
  isCurrent,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  memory: MemoryRow
  isCurrent: boolean
}) {
  const kind = KIND[memory.kind] ?? { label: memory.kind, variant: 'outline' as const }
  return (
    <li
      className={[
        'flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs',
        memory.valid ? '' : 'border-dashed opacity-60',
        isCurrent ? 'border-primary/40 bg-primary/5' : '',
      ].join(' ')}
    >
      <Badge variant={kind.variant}>{kind.label}</Badge>
      <span className={memory.valid ? 'text-foreground' : 'text-muted-foreground line-through'}>
        {memory.stage}
        {memory.period !== null && <span className="text-muted-foreground"> · period {memory.period}</span>}
      </span>
      {!memory.valid && (
        <Badge variant="outline" className="border-dashed text-muted-foreground" title="Retired by a save-reload rewind.">
          rewound
        </Badge>
      )}
      {memory.anchorId === '0' ? (
        <span className="ml-auto font-mono text-muted-foreground" title="Written before the first turn.">#0</span>
      ) : (
        <Link
          href={anchorHref(householdId, simId, params, memory.anchorId)}
          prefetch={false}
          className="ml-auto font-mono text-muted-foreground hover:text-foreground hover:underline"
          title="Jump to the turn this memory was written after."
        >
          #{memory.anchorId}
        </Link>
      )}
    </li>
  )
}
