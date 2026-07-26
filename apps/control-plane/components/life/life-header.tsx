/**
 * The life header, in two pieces, because the page is now tabbed and they belong in different
 * places:
 *
 *  - `LifeIdentity` — who this Sim is and what can be done to it. It sits ABOVE the tabs, so the
 *    name, the status and the start/stop controls never disappear behind whichever tab is open.
 *  - `LifeStats` — the lifetime totals, which are reference material and live in the info tab.
 *
 * The totals are labelled "across all runs" and the run count is shown as a stat, because a life
 * SPANS model switches — a number here that silently blended three models would misread as one.
 * The `llm_call` aggregate is kept honest the way `getLifeHeader` computes it: `unattributedCalls`
 * is surfaced as its own stat, so a reader can see spend that no single turn owns (a call whose turn
 * ended in a refusal keeps `decision_id` NULL) rather than having the per-turn sums quietly disagree
 * with the life total.
 */
import type { LifeHeader as LifeHeaderData } from '../../lib/life'
import { SimStatusBadge } from './status-badge'
import { TimeAgo, costLabel, groupDigits } from './format'

/**
 * `actions` is the Sim's own controls (configure / start / stop), passed in rather than imported so
 * this stays a Server Component: the controls are a client island, and the header should not become
 * one just to hold them.
 */
export function LifeIdentity({
  header,
  actions,
}: {
  header: LifeHeaderData
  actions?: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border bg-card p-5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <h1 className="font-heading text-xl font-medium">
            {header.simName ?? 'Unnamed Sim'}
          </h1>
          <SimStatusBadge status={header.status} />
        </div>
        <p className="text-xs text-muted-foreground">
          {header.householdName}
          <span className="px-1.5">·</span>
          <span className="font-mono">{header.playerId} · {header.simId}</span>
        </p>
      </div>
      <div className="flex flex-col items-end gap-2">
        <div className="text-right text-xs">
          <div className="text-muted-foreground">current model</div>
          {header.model === null ? (
            <span className="text-muted-foreground">not chosen</span>
          ) : (
            <span className="font-mono text-sm text-foreground">{header.model}</span>
          )}
        </div>
        {actions}
      </div>
    </div>
  )
}

export function LifeStats({ header }: { header: LifeHeaderData }) {
  const multiRun = header.runs !== '1' && header.runs !== '0'
  return (
    <div className="rounded-xl border bg-card p-5">
        <div className="mb-2 flex items-baseline gap-2">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Lifetime
          </span>
          <span className="text-xs text-muted-foreground">
            across all runs
            {multiRun && (
              <> — <span className="text-foreground">totals span {header.runs} model configurations</span></>
            )}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="turns">{groupDigits(header.turns)}</Stat>
          <Stat label="acts">{groupDigits(header.acts)}</Stat>
          <Stat
            label="refusals"
            hint="Server refusals (budget / no_lease / capacity / deadline) — the platform, not the Sim."
          >
            {groupDigits(header.refusals)}
          </Stat>
          <Stat label="runs" hint="Distinct (model, config) this life spanned.">
            {groupDigits(header.runs)}
          </Stat>
          <Stat label="distinct actions">{groupDigits(header.distinctActions)}</Stat>
          <Stat label="model calls">{groupDigits(header.calls)}</Stat>
          <Stat label="tokens">{groupDigits(header.totalTokens)}</Stat>
          <Stat label="spend" hint="Exact numeric, never routed through a float.">
            {costLabel(header.costUsd)}
          </Stat>
          <Stat
            label="unattributed spend"
            hint="Model calls whose turn ended in a refusal — real spend no single turn owns."
          >
            {groupDigits(header.unattributedCalls)}
          </Stat>
          <Stat label="open calls" hint="In flight or abandoned — completed_at is still NULL.">
            {groupDigits(header.openCalls)}
          </Stat>
          <Stat label="first seen">
            {header.firstActivityIso === null
              ? '—'
              : <TimeAgo iso={header.firstActivityIso} className="text-sm text-foreground" />}
          </Stat>
          <Stat label="last seen">
            {header.lastActivityIso === null
              ? '—'
              : <TimeAgo iso={header.lastActivityIso} className="text-sm text-foreground" />}
          </Stat>
        </div>
    </div>
  )
}

function Stat({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col" title={hint}>
      <span className="font-mono text-sm text-foreground tabular-nums">{children}</span>
      <span className="text-[11px] text-muted-foreground">{label}</span>
    </div>
  )
}
