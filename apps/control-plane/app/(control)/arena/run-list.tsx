'use client'

import { useEffect, useTransition } from 'react'
import { useRouter } from 'next/navigation'

import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table'
import type { ArenaRun } from '../../../lib/arena'

const REFRESH_INTERVAL_MS = 10_000

export function RunList({ runs }: { runs: ArenaRun[] }): React.JSX.Element {
  const router = useRouter()
  const [refreshing, startRefresh] = useTransition()

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh()
    }, REFRESH_INTERVAL_MS)
    return () => window.clearInterval(interval)
  }, [router])

  function refresh(): void {
    startRefresh(() => router.refresh())
  }

  if (runs.length === 0) {
    return (
      <div className="rounded-xl border border-dashed p-8 text-center">
        <h2 className="font-heading text-base font-medium">No runs yet</h2>
        <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
          Start a configured Sim and its first accepted event will open a run
          here.
        </p>
        <Button
          className="mt-4"
          size="sm"
          variant="outline"
          onClick={refresh}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
    )
  }

  return (
    <section className="overflow-hidden rounded-xl border">
      <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
        <p className="text-xs text-muted-foreground">
          Auto-refreshes every 10 seconds · totals remain exact database strings
        </p>
        <Button
          size="xs"
          variant="outline"
          onClick={refresh}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Run</TableHead>
            <TableHead>Model</TableHead>
            <TableHead>State</TableHead>
            <TableHead className="text-right">Events</TableHead>
            <TableHead className="text-right">Decisions</TableHead>
            <TableHead className="text-right">Actions</TableHead>
            <TableHead className="text-right">LLM calls</TableHead>
            <TableHead className="text-right">Tokens</TableHead>
            <TableHead className="text-right">Cost</TableHead>
            <TableHead>Activity</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map((run) => (
            <TableRow key={run.runId}>
              <TableCell>
                <div className="flex min-w-40 flex-col gap-0.5">
                  <span className="font-medium">
                    {run.simName ?? run.simId}
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {run.configDigest.slice(0, 10)}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <div className="flex max-w-64 flex-col gap-0.5">
                  <span className="truncate" title={run.model}>
                    {run.model}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {run.provider ?? 'Unknown provider'}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <Badge
                  variant={run.valid && run.status === 'running' ? 'default' : 'secondary'}
                  title={run.invalidReason ?? undefined}
                >
                  {run.valid ? run.status : 'invalid'}
                </Badge>
              </TableCell>
              <ExactCount value={run.eventCount} />
              <ExactCount value={run.decisionCount} />
              <ExactCount value={run.toolCallCount} />
              <ExactCount value={run.llmCallCount} />
              <TableCell
                className="text-right font-mono text-xs"
                title={tokenTitle(run)}
              >
                {groupDigits(run.totalTokens)}
              </TableCell>
              <TableCell className="text-right font-mono text-xs">
                {run.costUsd === null ? '—' : `$${run.costUsd}`}
              </TableCell>
              <TableCell>
                <div className="flex min-w-36 flex-col gap-0.5 text-xs">
                  <time dateTime={run.lastActivityAtIso}>
                    {utcMinute(run.lastActivityAtIso)}
                  </time>
                  <span className="text-[11px] text-muted-foreground">
                    started {utcMinute(run.startedAtIso)}
                  </span>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}

function ExactCount({ value }: { value: string }): React.JSX.Element {
  return (
    <TableCell className="text-right font-mono text-xs">
      {groupDigits(value)}
    </TableCell>
  )
}

function groupDigits(value: string): string {
  const [whole = value, fraction] = value.split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

function tokenTitle(run: ArenaRun): string {
  return `${run.promptTokens} prompt + ${run.completionTokens} completion = ${run.totalTokens} total`
}

function utcMinute(value: string): string {
  return `${value.slice(0, 10)} ${value.slice(11, 16)} UTC`
}
