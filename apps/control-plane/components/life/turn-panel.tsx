/**
 * L3 — the turn panel: what the Sim said, what it did, and then every piece of machinery that
 * produced it. It only ever RENDERS the heavy columns `getTurn` already fetched — it issues no query
 * of its own, so the column allowlist that keeps the list query cheap is never at risk.
 *
 * ─── ORDER: THE ACCOUNT FIRST, THE MACHINERY AFTER ──────────────────────────
 * Two halves, separated by a labelled rule.
 *
 *   THE ACCOUNT — what happened, in terms a person reads: the Sim's own words, the verdict, what
 *   woke it, what it perceived, how it reasoned. Short, and it answers "what did this Sim just do
 *   and why" without a click.
 *
 *   THE MACHINERY — the evidence you scroll to when you doubt the account, compact first: the reply
 *   as it arrived, the per-attempt accounting, the prompt as it was sent, and last the raw action
 *   menu, which is by far the longest thing here (thirty-odd affordances under six headings) and so
 *   folds behind one `<details>`.
 *
 * The menu used to sit fourth, above the perception, the reasoning, the reply and the accounting, so
 * everything a person actually reads was either squeezed above it or stranded a long scroll below it.
 * Nothing is summarised away by the move: the counts, the health flags and any action the model named
 * that was never offered all stay in the open, outside the fold.
 *
 * ─── AND NOTHING IS SAID TWICE ──────────────────────────────────────────────
 * The quote, the verdict and the reply are three views of one round trip, so each one shows only what
 * the others cannot. `decision.description` IS the reply's `reason` (act path) or its prose (decide
 * path), and `action_label` is the label it echoed — so §1 owns the words, §2 owns the settled result,
 * and §6 shows what settlement DROPPED: every call the model made rather than only the one that ran,
 * and the exact stored bytes.
 *
 * Heavy text sits inside native `<details>` so it is collapsed by default and needs no client
 * JavaScript to expand.
 */
import Link from 'next/link'

import { groupActions, offeredActions, type GroupableAction } from '../../lib/actions'
import { asRecord } from '../../lib/json'
import type { TurnDetail, TurnLlmCall } from '../../lib/life'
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
      {/* The account. `InItsOwnWords` renders nothing for an outcome that authored no reason, so a
          refusal simply opens on its verdict rather than on an empty quote. */}
      <InItsOwnWords turn={turn} />
      <Verdict turn={turn} />
      <WhatWokeIt householdId={householdId} simId={simId} params={params} turn={turn} siblingId={siblingId} />
      <WhatItPerceived turn={turn} />
      <Reasoning turn={turn} />

      <MachineryRule />

      {/* The machinery, compact first: the reply is a handful of rows, the accounting a grid of
          numbers, and the prompt and the menu are the two long ones. */}
      <RawReply turn={turn} />
      <Attempts turn={turn} />
      <PromptByLayer turn={turn} />
      <OfferedAskedRan turn={turn} />
    </div>
  )
}

/** Where the human account of the turn ends and the raw evidence begins. */
function MachineryRule() {
  return (
    <div className="flex items-center gap-3 pt-1">
      <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        Machinery
      </span>
      <span className="h-px flex-1 bg-border" />
      <span className="text-[11px] text-muted-foreground">
        the reply, the accounting, the prompt, the menu
      </span>
    </div>
  )
}

/* ─── §1 in its own words ────────────────────────────────────────────────── */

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
  // Prose the model wrote ALONGSIDE the call — rendered only when the quote is not already it.
  const aside = asideProse(turn)
  return (
    <Section title="In its own words">
      <blockquote className="border-l-2 border-primary/40 pl-3 text-lg leading-snug text-foreground">
        “{decision.description}”
      </blockquote>
      {aside !== null && (
        <p
          className="mt-2 text-sm whitespace-pre-wrap text-muted-foreground"
          title="Text the reply carried next to its tool call. Settlement keeps the reason, not this."
        >
          {aside}
        </p>
      )}
    </Section>
  )
}

/**
 * The reply's `text` field, and ONLY when it is not the quote above it.
 *
 * The quote is `decision.description`, and which part of the reply that is depends on the path: the
 * act path stores the tool call's `reason` (agent.ts), the decide path stores the prose reply itself
 * (decide.ts). So on a whole class of turns the prose and the reason are the same sentence, and
 * printing both — as the old "raw reply" section did, right under this quote — showed it twice.
 */
function asideProse(turn: TurnDetail): string | null {
  const reply = turn.llmCalls.at(-1)?.responseText ?? null
  const text = reply === null ? null : parseReply(reply)?.text?.trim() ?? null
  if (text === null || text === '') return null
  return text === (turn.decision.description ?? '').trim() ? null : text
}

/* ─── §2 the verdict ─────────────────────────────────────────────────────── */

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

/* ─── §3 what woke it ────────────────────────────────────────────────────── */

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

/* ─── §4 what it perceived ───────────────────────────────────────────────── */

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

/* ─── §5 reasoning ───────────────────────────────────────────────────────── */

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

/* ─── §6 the reply, verbatim ─────────────────────────────────────────────── */

/**
 * The reply AS IT ARRIVED — and deliberately only the parts of it that nothing above already says.
 *
 * This section used to print the prose and then a badge per tool call reading
 * `act(action_id · label)`. Both were restatements: the prose is the quote at the top of the panel
 * (`decision.description` IS the reply's `reason`, or on the decide path its prose), and the label is
 * the verdict's action. A reader comparing the three could not tell whether they were three facts or
 * one fact three times.
 *
 * What is genuinely only here: EVERY call the model made rather than only the one that settled, which
 * of them the turn actually dispatched, and the exact bytes stored in `response_text`.
 */
function RawReply({ turn }: { turn: TurnDetail }) {
  // The settled attempt's reply is the last one.
  const last = turn.llmCalls.at(-1)
  if (last === undefined || last.responseText === null) return null
  const parsed = parseReply(last.responseText)
  const ran = turn.decision.actionId

  return (
    <Section title="The reply, verbatim" subtitle="what the model returned, before settlement read it">
      <div className="flex flex-col gap-2">
        {parsed !== null && parsed.toolCalls.length > 0 && (
          <ul className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-lg border">
            {parsed.toolCalls.map((tc, i) => {
              const dispatched = tc.actionId !== null && tc.actionId === ran
              return (
                <li key={i} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                  <span className="shrink-0 font-mono text-foreground">{tc.name}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{tc.named ?? '…'}</span>
                  {dispatched ? (
                    <Badge variant="default" title="The call the verdict above settled on.">
                      dispatched
                    </Badge>
                  ) : (
                    <Badge variant="outline" title="Named in this reply, but not what the turn settled on — a second call, or one the safety layer stripped.">
                      not dispatched
                    </Badge>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {parsed !== null && parsed.text === null && (
          <p className="text-xs text-muted-foreground italic">
            No prose — the model chose to act, and a tool-call reply carries null text.
          </p>
        )}

        {/* Unparseable replies are shown open: the raw text is then the only record there is. */}
        <details className="rounded-lg border" open={parsed === null}>
          <summary className="cursor-pointer list-none px-3 py-2 text-xs text-muted-foreground hover:bg-muted/40">
            {parsed === null
              ? 'Not the { text, tool_calls } shape — the stored text, raw'
              : `The stored text, raw — ${groupDigits(String(last.responseText.length))} characters`}
          </summary>
          <pre className="overflow-x-auto border-t px-3 py-2 text-xs whitespace-pre-wrap">{last.responseText}</pre>
        </details>
      </div>
    </Section>
  )
}

/* ─── §7 attempts and accounting ─────────────────────────────────────────── */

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

/* ─── §8 the prompt, by layer ────────────────────────────────────────────── */

/** The standing self is collapsed by default; every turn of the conversation opens. */
const STANDING_SELF = 'who it is, standing'

function PromptByLayer({ turn }: { turn: TurnDetail }) {
  const promptText = turn.llmCalls.map((c) => c.promptText).find((t) => t !== null)
  if (promptText === undefined || promptText === null) return null
  const sections = splitPromptLayers(promptText)

  return (
    <Section title="The prompt, as the model received it" subtitle="the standing self, then each turn in order">
      <div className="flex flex-col gap-1.5">
        {sections.map((s, i) => (
          <details key={i} open={s.header !== STANDING_SELF} className="rounded-lg border">
            <summary className="cursor-pointer list-none px-3 py-2 font-mono text-xs text-muted-foreground hover:bg-muted/40">
              {s.header ?? 'preamble'}
            </summary>
            <div className="border-t">
              {s.header === STANDING_SELF && (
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

/* ─── §9 offered vs asked vs ran ─────────────────────────────────────────── */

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
          {/* The shape of the menu, before the menu itself: how much was on offer, how much of it the
              model named, whether anything ran. It is the part worth reading every time. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span><span className="font-mono text-foreground">{offered.length}</span> offered</span>
            <span><span className="font-mono text-foreground">{asked.size}</span> asked</span>
            <span><span className="font-mono text-foreground">{ran === null ? 0 : 1}</span> ran</span>
          </div>

          {/* Hallucinated asks stay OUT of the fold: an action the model named that the game never
              offered is a finding, not a detail, and it must not need a click to be seen. */}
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

          {/* Folded, because it is the single longest thing in the panel — thirty-odd rows under six
              headings. Nothing is summarised away: the counts, the health flags and any action the
              model named but was never offered are all above this line, in the open. Expanding gives
              the same grouped list, byte for byte the headings the prompt used. */}
          {offered.length > 0 && (
            <details className="rounded-lg border">
              <summary className="cursor-pointer list-none px-3 py-2 text-xs text-muted-foreground hover:bg-muted/40">
                The raw menu, grouped the way the prompt grouped it — {offered.length}{' '}
                {offered.length === 1 ? 'action' : 'actions'}
              </summary>
              <div className="border-t p-3">
                <OfferedActionGroups offered={offered} askedLabels={asked} ran={ran} />
              </div>
            </details>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">
        The menu is the RAW pre-denylist set the game produced. The screened set the model actually
        saw — and the [reference] it answered with, which is numbered within that screened set — is
        in the prompt&apos;s ACTION MENU layer, in the section above this one.
      </p>
    </Section>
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
  toolCalls: {
    name: string
    named: string | null
    /** The raw `action_id` arg — compared against `decision.action_id` to say which call dispatched. */
    actionId: string | null
    label: string | null
    args: unknown
  }[]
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
      actionId: text('action_id'),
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

/**
 * Show `prompt_text` the way the model received it: the standing self, then each turn of the
 * conversation in order.
 *
 * The column is `stableStringify({ system, messages })`, so the turns are already there — this
 * reads the structure rather than hunting for header strings inside a flattened blob, which is
 * what it used to do. Turns carry no headers now, and an archived turn whose text still contains
 * them simply displays them inline. Anything that is not that JSON shape is shown raw.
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
  const sections: PromptSection[] = [{ header: 'who it is, standing', body: obj['system'] }]
  if (Array.isArray(obj['messages'])) {
    let turn = 0
    for (const m of obj['messages']) {
      const mr = asRecord(m)
      if (mr === null || typeof mr['content'] !== 'string') continue
      turn += 1
      const role = mr['role'] === 'assistant' ? 'the Sim' : 'what reached it'
      sections.push({ header: `${turn}. ${role}`, body: mr['content'] })
    }
  }
  return sections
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
