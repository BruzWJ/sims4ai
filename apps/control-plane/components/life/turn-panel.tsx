/**
 * L3 — the turn panel, the reason this whole surface exists: what the model was OFFERED, what it
 * ASKED for, and what actually RAN, then the prompt, the reasoning, the raw reply, and the per-
 * attempt accounting. It only ever RENDERS the heavy columns `getTurn` already fetched — it issues
 * no query of its own, so the column allowlist that keeps the list route cheap is never at risk.
 *
 * Ordered by what a researcher asks first: the verdict, then the evidence (offered/asked/ran), then
 * the inputs (perception, reasoning, reply, prompt), then the accounting. Heavy text sits inside
 * native `<details>` so it is collapsed by default and needs no client JavaScript to expand.
 */
import Link from 'next/link'

import {
  ACTION_MENU_HEADER, groupActions, offeredActions, type GroupableAction,
} from '../../lib/actions'
import { asRecord } from '../../lib/json'
import type { TurnDetail, TurnLlmCall } from '../../lib/life'
import {
  CHARACTER_SHEET_HEADER, EVENT_HEADER, LIVE_STATE_HEADER, MEMORIES_HEADER,
  RECENT_LIFE_HEADER, WHERE_HEADER,
} from '../../lib/prompts'
import { Badge } from '../ui/badge'
import { absoluteUtc, costLabel, groupDigits, simClock } from './format'
import { DispatchStatusPill, OutcomeBadge, outcomeMeta } from './outcome'
import { turnHref } from './routes'

export function TurnPanel({
  householdId,
  simId,
  params,
  turn,
  siblingId,
}: {
  householdId: string
  simId: string
  /** Current searchParams — the sibling link swaps `?turn=` in place, keeping the list where it is. */
  params: Record<string, string | undefined>
  turn: TurnDetail
  /** A second decision for the same event (witnessed autonomy), if one exists. */
  siblingId: string | null
}) {
  return (
    <div className="flex flex-col gap-5">
      <WhatWokeIt householdId={householdId} simId={simId} params={params} turn={turn} siblingId={siblingId} />
      <Verdict turn={turn} />
      <InItsOwnWords turn={turn} />
      <OfferedAskedRan turn={turn} />
      <WhatItPerceived turn={turn} />
      <Reasoning turn={turn} />
      <RawReply turn={turn} />
      <PromptByLayer turn={turn} />
      <Attempts turn={turn} />
    </div>
  )
}

/* ─── §1 what woke it ────────────────────────────────────────────────────────── */

function WhatWokeIt({
  householdId,
  simId,
  params,
  turn,
  siblingId,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  turn: TurnDetail
  siblingId: string | null
}) {
  const { decision, event } = turn
  const scheduled = event === null && decision.requestId === null
  return (
    <Section title="What woke it">
      {event !== null ? (
        <div className="flex flex-col gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">event</Badge>
            <span className="font-medium">{event.type}</span>
            {event.urgent && <Badge variant="destructive">urgent</Badge>}
            <Badge variant="outline">{event.onLot ? 'on lot' : 'off lot'}</Badge>
            <Badge variant="outline">game speed {event.gameSpeed}</Badge>
          </div>
          <FactRow label="dedupe key" value={event.dedupeKey} mono />
          {decision.causedBy !== null && (
            <div className="text-xs text-muted-foreground">
              a consequence of <span className="font-mono">{decision.causedBy}</span>
            </div>
          )}
          {siblingId !== null && (
            <Link
              href={turnHref(householdId, simId, params, siblingId)}
              prefetch={false}
              className="w-fit"
            >
              <Badge variant="outline" title="A second decision exists for the same event — the game acted on its own.">
                witnessed autonomy · see sibling #{siblingId} →
              </Badge>
            </Link>
          )}
        </div>
      ) : scheduled ? (
        <div className="flex flex-col gap-2 text-sm">
          <div className="flex items-center gap-2">
            <Badge variant="secondary">scheduled reflection</Badge>
            <Badge variant="outline" title="Retroactively derived, not lived in the moment.">hindsight</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            A reflection turn — the Sim compressed its recent life into memory rather than answering
            a fresh event.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2 text-sm">
          <Badge variant="secondary">resumed</Badge>
          <FactRow label="request" value={decision.requestId} mono />
          <p className="text-xs text-muted-foreground">
            A parked turn that came back across the dispatch round trip.
          </p>
        </div>
      )}
    </Section>
  )
}

/* ─── §2 the verdict ─────────────────────────────────────────────────────────── */

function Verdict({ turn }: { turn: TurnDetail }) {
  const { decision } = turn
  return (
    <Section title="The verdict">
      <div className="flex flex-wrap items-center gap-2">
        <OutcomeBadge outcome={decision.outcome} />
        {decision.actionLabel !== null && <span className="font-medium">{decision.actionLabel}</span>}
        {decision.status !== null && <DispatchStatusPill status={decision.status} />}
        {decision.latencyMs > 0 && (
          <span className="text-xs text-muted-foreground">{Math.round(decision.latencyMs)} ms (whole request)</span>
        )}
      </div>
      {decision.status === 'opened' && (
        <p className="mt-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">opened</span> means it drilled into its own
          choices and ran nothing — the action id and label were stripped at settlement.
        </p>
      )}
      {decision.error !== null && (
        <p className="mt-2 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
          {decision.error}
        </p>
      )}
    </Section>
  )
}

/* ─── §3 in its own words ────────────────────────────────────────────────────── */

function InItsOwnWords({ turn }: { turn: TurnDetail }) {
  const { decision } = turn
  const narrates = outcomeMeta(decision.outcome).narrates
  // `drive` has no authored reason; render nothing synthetic to fill it (ARCHITECTURE §5).
  if (!narrates || decision.description === null) {
    if (decision.outcome === 'drive') {
      return (
        <Section title="In its own words">
          <p className="text-sm text-muted-foreground italic">
            Autopilot — a survival drive chose this. There is no authored reason.
          </p>
        </Section>
      )
    }
    return null
  }
  return (
    <Section title="In its own words">
      <blockquote className="border-l-2 border-primary/40 pl-3 text-lg leading-snug text-foreground">
        “{decision.description}”
      </blockquote>
    </Section>
  )
}

/* ─── §4 offered vs asked vs ran ─────────────────────────────────────────────── */

/**
 * The offered menu under the very same headings the prompt used — one `groupActions` call, one set
 * of heading strings, so what a researcher reads here is the structure the model read there.
 */
export function OfferedActionGroups({
  offered,
  askedLabels,
  ran,
}: {
  offered: readonly GroupableAction[]
  /** What the model echoed back — the menu reference it used was scoped to the screened menu. */
  askedLabels: ReadonlySet<string>
  ran: string | null
}) {
  return (
    <div className="flex flex-col gap-3">
      {groupActions(offered).map((group) => (
        <div key={group.source} className="flex flex-col gap-1">
          <p className="text-xs font-medium text-foreground">{group.heading}</p>
          {group.sections.map((section) => (
            <div key={`${section.target}\n${section.category}`} className="flex flex-col gap-1">
              {section.heading !== '' && (
                <p className="text-[11px] text-muted-foreground">{section.heading}</p>
              )}
              <ul className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-lg border text-sm">
                {section.actions.map((action) => (
                  <li key={action.id} className="flex items-center gap-2 px-3 py-1.5">
                    <span className="min-w-0 flex-1 truncate">{action.label}</span>
                    {/* The room's object is already in the heading; every other surface names it here. */}
                    {section.target === '' && action.target !== '' && (
                      <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">{action.target}</span>
                    )}
                    <span className="hidden font-mono text-[10px] text-muted-foreground sm:inline">{shortId(action.id)}</span>
                    {askedLabels.has(action.label) && <Badge variant="secondary" title="The model named this action.">asked</Badge>}
                    {action.id === ran && <Badge variant="default" title="This action executed.">ran</Badge>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function OfferedAskedRan({ turn }: { turn: TurnDetail }) {
  const offered = offeredActions(turn.event?.actionMenu)
  const asked = askedActionLabels(turn.llmCalls)
  const ran = turn.decision.actionId
  const offeredLabels = new Set(offered.map((o) => o.label))
  const health = extractActionsHealth(turn.event?.actionsHealth)

  // Actions the model named that were never in the offered menu — hallucinated or stripped.
  const askedNotOffered = [...asked].filter((label) => !offeredLabels.has(label))

  return (
    <Section title="Offered vs asked vs ran" subtitle="the raw game menu, what the model named, and what actually executed">
      {health.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {health.map((h) => (
            <Badge key={h.source} variant={h.status === 'ready' ? 'outline' : 'destructive'} title={h.reasons.join(' · ') || undefined}>
              {h.source}: {h.status}
            </Badge>
          ))}
        </div>
      )}
      {offered.length === 0 && askedNotOffered.length === 0 ? (
        <p className="text-sm text-muted-foreground">The game offered no actions this turn.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <OfferedActionGroups offered={offered} askedLabels={asked} ran={ran} />
          {askedNotOffered.length > 0 && (
            <ul className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-lg border text-sm">
              {askedNotOffered.map((label) => (
                <li key={label} className="flex items-center gap-2 px-3 py-1.5">
                  <Badge variant="destructive" className="shrink-0 text-[10px]">not offered</Badge>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground line-through">{label}</span>
                  <Badge variant="destructive" title="Named by the model but never in the offered menu — hallucinated, or stripped by the safety layer before dispatch.">
                    asked · dropped
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">
        The menu is the RAW pre-denylist set the game produced. The screened set the model actually
        saw — and the [reference] it answered with, which is numbered within that screened set — is
        in the prompt&apos;s ACTION MENU layer below.
      </p>
    </Section>
  )
}

/* ─── §5 what it perceived ───────────────────────────────────────────────────── */

function WhatItPerceived({ turn }: { turn: TurnDetail }) {
  const ctx = asRecord(turn.event?.simContext)
  if (turn.event === null || ctx === null) return null
  const needs = asRecord(ctx['needs'])
  const clock = simClock(turn.event.simDay, turn.event.simHour)
  const scalars = Object.entries(ctx).filter(
    ([k, v]) => k !== 'needs' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'),
  )

  return (
    <Section title="What it perceived" subtitle="the Sim's own state at the moment it decided">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2 text-xs">
          {clock !== null && <Badge variant="outline">{clock}</Badge>}
          <Badge variant="outline">{turn.event.onLot ? 'on lot' : 'off lot'}</Badge>
          {turn.event.urgent && <Badge variant="destructive">urgent</Badge>}
          <Badge variant="outline">game speed {turn.event.gameSpeed}</Badge>
        </div>

        {needs !== null && Object.keys(needs).length > 0 && (
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
            {Object.entries(needs).map(([name, value]) => (
              <NeedBar key={name} name={name} value={typeof value === 'number' ? value : null} />
            ))}
          </div>
        )}

        {scalars.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {scalars.map(([k, v]) => (
              <span key={k}>
                <span className="text-muted-foreground">{k}: </span>
                <span className="font-medium">{String(v)}</span>
              </span>
            ))}
          </div>
        )}

        {turn.event.characterSheet !== null && (
          <details className="rounded-lg border">
            <summary className="cursor-pointer list-none px-3 py-2 text-xs text-muted-foreground hover:bg-muted/40">
              Character sheet — traits, skills, relationships, career, age (the slow half)
            </summary>
            <pre className="overflow-x-auto border-t px-3 py-2 text-xs whitespace-pre-wrap">{turn.event.characterSheet}</pre>
          </details>
        )}
      </div>
    </Section>
  )
}

function NeedBar({ name, value }: { name: string; value: number | null }) {
  // Sims commodities run roughly −100..100; normalise to a 0..100 fill for the bar.
  const pct = value === null ? null : Math.max(0, Math.min(100, (value + 100) / 2))
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex justify-between text-[11px]">
        <span className="text-muted-foreground capitalize">{name}</span>
        <span className="font-mono tabular-nums">{value === null ? '—' : Math.round(value)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        {pct !== null && (
          <div
            className={pct < 25 ? 'h-full bg-destructive/70' : 'h-full bg-primary/70'}
            style={{ width: `${pct}%` }}
          />
        )}
      </div>
    </div>
  )
}

/* ─── §6 reasoning ───────────────────────────────────────────────────────────── */

function Reasoning({ turn }: { turn: TurnDetail }) {
  const reasoning = turn.llmCalls.map((c) => c.reasoningText).find((t) => t !== null && t.trim() !== '')
  if (reasoning === undefined || reasoning === null) return null
  return (
    <Section title="Reasoning">
      <details className="rounded-lg border">
        <summary className="cursor-pointer list-none px-3 py-2 text-sm text-muted-foreground hover:bg-muted/40">
          The model&apos;s thinking — collapsed by default (it is large)
        </summary>
        <pre className="overflow-x-auto border-t px-3 py-2 text-xs whitespace-pre-wrap">{reasoning}</pre>
      </details>
    </Section>
  )
}

/* ─── §7 the raw reply ───────────────────────────────────────────────────────── */

function RawReply({ turn }: { turn: TurnDetail }) {
  // The settled attempt's reply is the last one; show it as its two parts.
  const last = turn.llmCalls.at(-1)
  if (last === undefined || last.responseText === null) return null
  const parsed = parseReply(last.responseText)
  return (
    <Section title="The raw reply">
      {parsed === null ? (
        <pre className="overflow-x-auto rounded-lg border px-3 py-2 text-xs whitespace-pre-wrap">{last.responseText}</pre>
      ) : (
        <div className="flex flex-col gap-3">
          {parsed.text === null ? (
            <p className="text-xs text-muted-foreground italic">
              No prose — the model chose to act (a tool-call reply has null text).
            </p>
          ) : (
            <p className="text-sm whitespace-pre-wrap">{parsed.text}</p>
          )}
          {parsed.toolCalls.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {parsed.toolCalls.map((tc, i) => (
                <Badge key={i} variant="secondary" className="font-mono" title={JSON.stringify(tc.args)}>
                  {tc.name}({tc.named ?? '…'})
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </Section>
  )
}

/* ─── §8 the prompt, by layer ────────────────────────────────────────────────── */

const DEFAULT_OPEN = new Set<string>([MEMORIES_HEADER, RECENT_LIFE_HEADER, EVENT_HEADER])

function PromptByLayer({ turn }: { turn: TurnDetail }) {
  const promptText = turn.llmCalls.map((c) => c.promptText).find((t) => t !== null)
  if (promptText === undefined || promptText === null) return null
  const sections = splitPromptLayers(promptText)

  return (
    <Section title="The prompt, by layer" subtitle="split on the exact header strings the prompt builder emits">
      <div className="flex flex-col gap-1.5">
        {sections.map((s, i) => (
          <details key={i} open={s.header !== null && DEFAULT_OPEN.has(s.header)} className="rounded-lg border">
            <summary className="cursor-pointer list-none px-3 py-2 font-mono text-xs text-muted-foreground hover:bg-muted/40">
              {s.header ?? 'preamble'}
            </summary>
            <div className="border-t">
              {s.header === CHARACTER_SHEET_HEADER && (
                <p className="border-b bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                  This section contains the soul verbatim — the GROUND TRUTH for what the Sim believed
                  about itself then. The memory rail is a derived approximation; where they disagree,
                  the prompt wins.
                </p>
              )}
              <pre className="overflow-x-auto px-3 py-2 text-xs whitespace-pre-wrap">{s.body.trim()}</pre>
            </div>
          </details>
        ))}
      </div>
    </Section>
  )
}

/* ─── §9 attempts and accounting ─────────────────────────────────────────────── */

function Attempts({ turn }: { turn: TurnDetail }) {
  if (turn.llmCalls.length === 0) {
    return (
      <Section title="Attempts and accounting">
        <p className="text-sm text-muted-foreground">No model call backed this turn.</p>
      </Section>
    )
  }
  return (
    <Section
      title="Attempts and accounting"
      subtitle={turn.llmCalls.length === 1 ? undefined : `${turn.llmCalls.length} physical attempts`}
    >
      <div className="flex flex-col gap-2">
        {turn.llmCalls.map((call, i) => (
          <AttemptRow key={call.id} call={call} index={i} total={turn.llmCalls.length} />
        ))}
      </div>
    </Section>
  )
}

function AttemptRow({ call, index, total }: { call: TurnLlmCall; index: number; total: number }) {
  const rerouted = call.servedModel !== null && call.servedModel !== call.requestedModel
  const state = attemptState(call)
  const cachedPct = call.promptTokens > 0
    ? Math.round((call.cachedPromptTokens / call.promptTokens) * 100)
    : 0

  return (
    <div className="rounded-lg border p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {total > 1 && <Badge variant="outline">attempt {index + 1}/{total}</Badge>}
        <Badge variant={state.variant} title={state.explain}>{state.label}</Badge>
        {call.finishReason !== null && (
          <span className="text-muted-foreground" title="finish_reason sits next to outcome — it explains a truncation better than 'error'.">
            finish: <span className="font-mono text-foreground">{call.finishReason}</span>
          </span>
        )}
        <span className="ml-auto text-muted-foreground">{Math.round(call.latencyMs)} ms</span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <span className="font-mono">{call.provider}</span>
        <span>·</span>
        <span className="font-mono text-foreground">{call.requestedModel}</span>
        {rerouted && (
          <>
            <span>→</span>
            <span className="font-mono text-foreground" title="OpenRouter served a different model than requested.">
              {call.servedModel}
            </span>
            <Badge variant="destructive" className="text-[10px]">rerouted</Badge>
          </>
        )}
      </div>

      {call.error !== null && (
        <p className="mt-2 rounded border border-destructive/40 bg-destructive/5 p-1.5 text-destructive">
          {call.error}
        </p>
      )}

      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        <Metric label="prompt" value={groupDigits(String(call.promptTokens))} hint={`${cachedPct}% cached · ⊂ includes cached_prompt_tokens`} />
        <Metric label="completion" value={groupDigits(String(call.completionTokens))} hint="⊃ reasoning_tokens — never added to the total" />
        <Metric label="reasoning" value={groupDigits(String(call.reasoningTokens))} hint="⊂ completion_tokens" />
        <Metric label="total" value={groupDigits(String(call.totalTokens))} />
        <Metric label="cached" value={`${cachedPct}%`} hint={`${groupDigits(String(call.cachedPromptTokens))} of ${groupDigits(String(call.promptTokens))} prompt tokens`} />
        <Metric label="cost" value={costLabel(call.costUsd)} hint="Exact numeric, never a float." />
        {call.generationId !== null && <Metric label="generation" value={call.generationId} mono />}
        <Metric label="started" value={absoluteUtc(call.startedAtIso)} />
      </div>
    </div>
  )
}

/* ─── section chrome + small parts ───────────────────────────────────────────── */

function Section({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: string | undefined
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {subtitle !== undefined && <span className="text-[11px] text-muted-foreground">{subtitle}</span>}
      </div>
      {children}
    </section>
  )
}

function FactRow({ label, value, mono }: { label: string; value: string | null; mono?: boolean }) {
  if (value === null) return null
  return (
    <div className="text-xs">
      <span className="text-muted-foreground">{label}: </span>
      <span className={mono ? 'font-mono text-foreground' : 'text-foreground'}>{value}</span>
    </div>
  )
}

function Metric({ label, value, hint, mono }: { label: string; value: string; hint?: string; mono?: boolean }) {
  return (
    <div className="flex flex-col" title={hint}>
      <span className={mono ? 'truncate font-mono text-foreground' : 'font-mono text-foreground tabular-nums'}>{value}</span>
      <span className="text-[10px] text-muted-foreground">{label}</span>
    </div>
  )
}

/* ─── parsing helpers (all defensive over unknown jsonb / serialised text) ─────── */

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id
}

function extractActionsHealth(actionsHealth: unknown): { source: string; status: string; reasons: string[] }[] {
  const health = asRecord(actionsHealth)
  if (health === null) return []
  const out: { source: string; status: string; reasons: string[] }[] = []
  for (const source of ['dynamic', 'life']) {
    const branch = asRecord(health[source])
    if (branch === null) continue
    const status = typeof branch['status'] === 'string' ? branch['status'] : 'unknown'
    const reasons = Array.isArray(branch['reasons']) ? branch['reasons'].filter((r): r is string => typeof r === 'string') : []
    out.push({ source, status, reasons })
  }
  return out
}

interface ParsedReply {
  text: string | null
  toolCalls: { name: string; named: string | null; label: string | null; args: unknown }[]
}

function parseReply(responseText: string): ParsedReply | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(responseText)
  } catch {
    return null
  }
  const obj = asRecord(parsed)
  if (obj === null || !('text' in obj) || !('tool_calls' in obj)) return null
  const rawCalls = Array.isArray(obj['tool_calls']) ? obj['tool_calls'] : []
  const toolCalls = rawCalls.map((tc) => {
    const c = asRecord(tc)
    const args = c === null ? null : asRecord(c['args'])
    const text = (key: string): string | null =>
      args !== null && typeof args[key] === 'string' && args[key] !== '' ? args[key] : null
    // The reference is scoped to the menu of THAT turn, so it is evidence, never an identity.
    const named = [text('action_id'), text('label')].filter((part) => part !== null).join(' · ')
    return {
      name: c !== null && typeof c['name'] === 'string' ? c['name'] : 'call',
      named: named === '' ? null : named,
      label: text('label'),
      args: c?.['args'] ?? null,
    }
  })
  return { text: typeof obj['text'] === 'string' ? obj['text'] : null, toolCalls }
}

/**
 * What the model named, by the label it echoed back.
 *
 * Not by reference: a reference is positional in the SCREENED menu, and this panel shows the raw
 * pre-denylist one, so every entry the denylist stripped would shift it. The echo the safety gate
 * requires (§9) is the one part of the call that means the same thing in both lists.
 */
export function askedActionLabels(calls: readonly TurnLlmCall[]): Set<string> {
  const labels = new Set<string>()
  for (const call of calls) {
    if (call.responseText === null) continue
    const parsed = parseReply(call.responseText)
    if (parsed === null) continue
    // The echo is the whole line — "Chat — Bella" — and the row is keyed by its label alone.
    for (const tc of parsed.toolCalls) if (tc.label !== null) labels.add(tc.label.split(' — ')[0]!)
  }
  return labels
}

interface PromptSection {
  header: string | null
  body: string
}

const PROMPT_HEADERS = [
  CHARACTER_SHEET_HEADER, LIVE_STATE_HEADER, WHERE_HEADER, MEMORIES_HEADER,
  RECENT_LIFE_HEADER, ACTION_MENU_HEADER, EVENT_HEADER,
]

/**
 * Split `prompt_text` into its layers on the exact header strings. In production the column is
 * `stableStringify({ system, messages })`; we split the `system` string (which carries every
 * context layer) and append the message contents (the EVENT / REFLECTION block). Anything that is
 * not that JSON shape (e.g. a test fixture) is returned as one raw section.
 */
function splitPromptLayers(promptText: string): PromptSection[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(promptText)
  } catch {
    return [{ header: null, body: promptText }]
  }
  const obj = asRecord(parsed)
  if (obj === null || typeof obj['system'] !== 'string') {
    return [{ header: null, body: promptText }]
  }
  let combined = obj['system']
  if (Array.isArray(obj['messages'])) {
    for (const m of obj['messages']) {
      const mr = asRecord(m)
      if (mr !== null && typeof mr['content'] === 'string') combined += `\n${mr['content']}`
    }
  }
  return sectionsByHeaders(combined, PROMPT_HEADERS)
}

function sectionsByHeaders(text: string, headers: string[]): PromptSection[] {
  const found = headers
    .map((h) => ({ h, i: text.indexOf(h) }))
    .filter((x) => x.i >= 0)
    .sort((a, b) => a.i - b.i)
  if (found.length === 0) return [{ header: null, body: text }]

  const out: PromptSection[] = []
  if (found[0]!.i > 0) {
    const pre = text.slice(0, found[0]!.i).trim()
    if (pre !== '') out.push({ header: null, body: pre })
  }
  for (let k = 0; k < found.length; k += 1) {
    const start = found[k]!.i
    const end = k + 1 < found.length ? found[k + 1]!.i : text.length
    const segment = text.slice(start, end)
    const nl = segment.indexOf('\n')
    out.push({
      header: found[k]!.h,
      body: nl >= 0 ? segment.slice(nl + 1) : '',
    })
  }
  return out
}

function attemptState(call: TurnLlmCall): { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline'; explain: string } {
  if (call.outcome === 'ok') return { label: 'ok', variant: 'default', explain: 'The attempt returned a reply.' }
  if (call.outcome === 'error') return { label: 'error', variant: 'destructive', explain: 'The attempt failed.' }
  // pending: in flight vs abandoned is a third state, never "error" (spec §9).
  if (call.completedAtIso === null) {
    const started = Date.parse(call.startedAtIso)
    const stale = !Number.isNaN(started) && Date.now() - started > 5 * 60_000
    return stale
      ? { label: 'abandoned', variant: 'outline', explain: 'Started, never completed, and stale — the process was likely killed mid-turn.' }
      : { label: 'in flight', variant: 'secondary', explain: 'Started and not yet completed.' }
  }
  return { label: call.outcome, variant: 'outline', explain: '' }
}
