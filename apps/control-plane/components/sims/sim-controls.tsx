'use client'

/**
 * The controls that decide whether one Sim is alive: Configure, and Start / Stop.
 *
 * ONE cluster, used by both surfaces — the roster card at /sims and the Sim's own life page — so
 * there is no second place where "start" could come to mean something slightly different.
 *
 * ARCHITECTURE.md §9: Start is unavailable without a model, and says why. `setSimStatus` refuses
 * that start in its WHERE clause, so offering the button would be offering an action guaranteed to
 * fail. The server keeps its refusal regardless — this is the explanation, not the gate.
 */
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Loader2Icon, PlayIcon, Settings2Icon, SquareIcon } from 'lucide-react'
import { toast } from 'sonner'

import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { useRefreshHold } from './auto-refresh'
import { mutate } from './mutate'
import { simLabel, type SimSettings } from './settings'
import { SimConfigDialog } from './sim-config-dialog'

export function SimControls({ sim, className }: { sim: SimSettings; className?: string }) {
  const router = useRouter()
  const [configuring, setConfiguring] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  // Neither an open dialog nor an in-flight start should be re-rendered out from under itself by
  // the roster poll. No-op on pages that do not poll.
  useRefreshHold(configuring || busy)

  const running = sim.status === 'enabled'
  const playable = sim.model !== null

  async function control(action: 'start' | 'stop') {
    setBusy(true)
    try {
      await mutate(sim, 'POST', { action })
      toast.success(`${simLabel(sim)} ${action === 'start' ? 'started' : 'stopped'}`)
      router.refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'that did not work')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={['flex items-center gap-2', className ?? ''].join(' ')}>
      <Button variant="outline" size="sm" onClick={() => setConfiguring(true)} disabled={busy}>
        <Settings2Icon /> Configure
      </Button>

      {running ? (
        <Button variant="outline" size="sm" onClick={() => control('stop')} disabled={busy}>
          {busy ? <Loader2Icon className="animate-spin" /> : <SquareIcon />} Stop
        </Button>
      ) : playable ? (
        <Button size="sm" onClick={() => control('start')} disabled={busy}>
          {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />} Start
        </Button>
      ) : (
        <Tooltip>
          {/*
            The trigger is the SPAN, not the button. A disabled button emits no pointer events and
            nothing bubbles out of it, so a tooltip attached to it never opens — which would leave
            the operator with a dead control and no explanation, the exact situation this tooltip
            exists to prevent. `pointer-events-none` on the button hands hover to the span.
          */}
          <TooltipTrigger render={<span className="inline-flex" tabIndex={0} />}>
            <Button size="sm" disabled className="pointer-events-none">
              <PlayIcon /> Start
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            Pick a model in Configure first — a Sim with no model cannot be started.
          </TooltipContent>
        </Tooltip>
      )}

      {configuring && (
        // Keyed by identity so the form's pristine copy is re-derived per Sim rather than carrying
        // the previously configured Sim's edits across.
        <SimConfigDialog
          key={`${sim.playerId} ${sim.simId}`}
          sim={sim}
          onClose={() => setConfiguring(false)}
        />
      )}
    </div>
  )
}
