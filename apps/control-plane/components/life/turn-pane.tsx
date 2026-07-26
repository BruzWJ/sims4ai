/**
 * The right-hand half of the turns tab: whichever turn `?turn=` names, or the placeholder that says
 * what this column is for.
 *
 * The turn used to be a route of its own. It is a query parameter on the life page now, so opening
 * one keeps the list, the day grid and the scroll position exactly where they were — the two panes
 * are one screen, not two pages. Everything a route gave up is still here: the URL is citeable on a
 * cold load (`?turn=8412` opens straight into this panel), `getTurn` is still the ONE read permitted
 * the heavy text columns, and it still proves ownership in SQL.
 *
 * Like the list beside it, this column owns its own scrollbar: the header stays put and only the
 * body moves, so a 200-line prompt never pushes the list off the screen.
 */
import Link from 'next/link'

import type { TurnDetail } from '../../lib/life'
import { simClock } from './format'
import { OutcomeBadge } from './outcome'
import { lifeQueryHref } from './routes'
import { TurnPanel } from './turn-panel'

export function TurnPane({
  householdId,
  simId,
  params,
  requestedId,
  turn,
  siblingId,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  /** What the URL asked for — set with no `turn` when the id names nothing this account owns. */
  requestedId: string | null
  turn: TurnDetail | null
  siblingId: string | null
}) {
  if (turn === null) {
    return (
      <Shell>
        {/* `min-h` so the placeholder still reads as a panel when the columns stack and the box has
            no height handed to it. */}
        <div className="flex h-full min-h-[14rem] items-center justify-center p-8 text-center">
          {requestedId === null ? (
            <p className="max-w-xs text-sm text-muted-foreground">
              Pick a turn on the left to see what the model was offered, what it asked for, and what
              actually ran.
            </p>
          ) : (
            <p className="max-w-xs text-sm text-muted-foreground">
              Turn <span className="font-mono text-foreground">#{requestedId}</span> is not part of
              this life.
            </p>
          )}
        </div>
      </Shell>
    )
  }

  const clock = simClock(turn.decision.simDay, turn.decision.simHour)

  return (
    <Shell>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <h2 className="font-heading text-base font-medium">
          Turn <span className="font-mono">#{turn.decision.id}</span>
        </h2>
        <OutcomeBadge outcome={turn.decision.outcome} />
        {clock !== null && <span className="text-xs text-muted-foreground">{clock}</span>}
        <Link
          href={lifeQueryHref(householdId, simId, params, { turn: null })}
          aria-label="Close the turn panel"
          title="Close"
          className="ml-auto rounded-md border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          ✕
        </Link>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <TurnPanel
          householdId={householdId}
          simId={simId}
          params={params}
          turn={turn}
          siblingId={siblingId}
        />
      </div>
    </Shell>
  )
}

/** The column box: fills the height it is given, and scrolls inside it rather than growing. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border bg-card">
      {children}
    </div>
  )
}
