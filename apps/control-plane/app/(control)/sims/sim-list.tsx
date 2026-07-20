'use client'

/**
 * The Sim table and its controls.
 *
 * Two rules shape this file, and both come from PORTING.md F2 — a Sim nobody configured must
 * never spend a token:
 *
 *  1. `unconfigured` is styled to be unmissable. It is not a neutral "pending" state, it means
 *     "this Sim will not act", and an operator who reads it as "still loading" will sit waiting
 *     for a Sim that is never going to do anything.
 *  2. Start is unavailable without a model, and says why. `setSimStatus` refuses that start in
 *     its WHERE clause, so offering the button would be offering an action guaranteed to fail.
 *     The server keeps its refusal regardless — this is the explanation, not the gate.
 */

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Loader2Icon, PlayIcon, Settings2Icon, SquareIcon } from 'lucide-react'
import { toast } from 'sonner'

import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
import { Textarea } from '../../../components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../components/ui/tooltip'
import type { SimStatus } from '../../../lib/control'

/**
 * A row as the server hands it over. Deliberately narrower than `SimConfig`: `userId` is a
 * tenancy fact the browser has no use for, and `params` is arbitrary jsonb. `lastSeenIso` is the
 * page's own augmentation — see the comment on it in page.tsx.
 */
export interface SimRow {
  playerId: string
  simId: string
  simName: string | null
  householdName: string | null
  status: SimStatus
  provider: string | null
  model: string | null
  /** Decimal STRING — PORTING.md A1. Never parse this into a number to display it. */
  budgetUsd: string | null
  maxLlmCallsPerHour: number | null
  minResponseIntervalS: number | null
  /** The soul. NULL means "this prompt layer does not exist", not "empty" — see ConfigDialog. */
  profile: string | null
  goals: string | null
  routine: string | null
  lastSeenIso: string | null
}

const rowKey = (s: SimRow) => `${s.playerId} ${s.simId}`

/** Mirrors `isPlayable()` in lib/control.ts and the `model IS NOT NULL` guard in `setSimStatus`.
 *  Not imported, because that helper takes a full `SimConfig` and this row is intentionally not
 *  one. If the server-side rule ever changes, this must change with it. */
const isPlayable = (s: SimRow) => Boolean(s.model)

export function SimList({ sims }: { sims: SimRow[] }) {
  const router = useRouter()
  const [openKey, setOpenKey] = React.useState<string | null>(null)
  const [busyKey, setBusyKey] = React.useState<string | null>(null)

  /**
   * Sims appear here only when the game sends an event, which happens on its own schedule and
   * nowhere near this page's render. Without a poll the documented flow ("start the game, load a
   * household, watch them show up") ends with the operator staring at a stale empty table and
   * concluding the mod is broken.
   *
   * Paused while a dialog is open or a mutation is in flight: a refresh mid-edit re-renders the
   * form underneath the person typing in it.
   */
  React.useEffect(() => {
    if (openKey !== null || busyKey !== null) return
    const id = setInterval(() => {
      if (!document.hidden) router.refresh()
    }, 10_000)
    return () => clearInterval(id)
  }, [router, openKey, busyKey])

  const open = sims.find((s) => rowKey(s) === openKey) ?? null

  /**
   * One section per household, so a player with several families does not get one flat list of
   * first names with no way to tell whose is whose.
   *
   * Grouping only — identity is still (player_id, sim_id), so a Sim that moves house or marries
   * out keeps its continuous life and simply appears under a different heading.
   *
   * Sims from a mod build that predates household reporting, or whose household the game would
   * not name, collect under one trailing group rather than vanishing.
   */
  const households = React.useMemo(() => {
    const by = new Map<string, SimRow[]>()
    for (const s of sims) {
      const key = s.householdName ?? ''
      const list = by.get(key)
      if (list) list.push(s)
      else by.set(key, [s])
    }
    return [...by.entries()]
      .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
      .map(([name, rows]) => ({ name: name === '' ? null : name, rows }))
  }, [sims])

  if (sims.length === 0) return <EmptyState />

  return (
    <>
      <div className="flex flex-col gap-6">
      {households.map((household) => (
      <div key={household.name ?? '__none'} className="flex flex-col gap-2">
        {households.length > 1 && (
          <div className="flex items-baseline gap-2 px-1">
            <h2 className="text-sm font-medium">
              {household.name ?? 'Household not reported'}
            </h2>
            <span className="text-xs text-muted-foreground">
              {household.rows.length} {household.rows.length === 1 ? 'Sim' : 'Sims'}
            </span>
          </div>
        )}
      <div className="overflow-x-auto rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Sim</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Budget</TableHead>
              <TableHead>Last seen</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {household.rows.map((sim) => (
              <TableRow key={rowKey(sim)}>
                <TableCell>
                  <div className="font-medium">{sim.simName ?? 'Unnamed Sim'}</div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {sim.playerId} · {sim.simId}
                  </div>
                </TableCell>
                <TableCell>
                  <StatusBadge status={sim.status} />
                </TableCell>
                <TableCell>
                  {sim.model === null ? (
                    <span className="text-muted-foreground">not chosen</span>
                  ) : (
                    <span className="font-mono text-xs">{sim.model}</span>
                  )}
                </TableCell>
                <TableCell className="font-mono text-xs">
                  {/* Rendered as the exact string Postgres returned. Formatting it through a
                      Number would round money for no reason at all — PORTING.md A1. */}
                  {sim.budgetUsd === null ? (
                    <span className="font-sans text-muted-foreground">none</span>
                  ) : (
                    `$${sim.budgetUsd}`
                  )}
                </TableCell>
                <TableCell>
                  <LastSeen iso={sim.lastSeenIso} />
                </TableCell>
                <TableCell>
                  <RowActions
                    sim={sim}
                    busy={busyKey === rowKey(sim)}
                    disabled={busyKey !== null}
                    onConfigure={() => setOpenKey(rowKey(sim))}
                    onBusy={setBusyKey}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      </div>
      ))}
      </div>

      {open !== null && (
        <ConfigDialog
          // Remount per Sim so the form's initial state is re-derived from that row instead of
          // carrying the previous Sim's edits across.
          key={rowKey(open)}
          sim={open}
          onClose={() => setOpenKey(null)}
        />
      )}
    </>
  )
}

/* ─── status ───────────────────────────────────────────────────────────────── */

const STATUS: Record<
  SimStatus,
  { label: string; explain: string; variant: 'default' | 'secondary' | 'outline' | 'destructive' }
> = {
  // Not `secondary`: an unconfigured Sim is not merely idle, it is incapable of acting, and it is
  // the only state on this page that needs the operator to do something.
  unconfigured: {
    label: 'unconfigured',
    explain: 'No model chosen. This Sim will not act — configure it, then start it.',
    variant: 'destructive',
  },
  ready: {
    label: 'ready',
    explain: 'Configured but not started. It will not act until you press Start.',
    variant: 'secondary',
  },
  running: {
    label: 'running',
    explain: 'Acting on game events, and spending against its budget.',
    variant: 'default',
  },
  stopped: {
    label: 'stopped',
    explain: 'Stopped by you. Events still arrive and are recorded, but it will not act.',
    variant: 'outline',
  },
}

function StatusBadge({ status }: { status: SimStatus }) {
  const meta = STATUS[status]
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>
        <Badge
          variant={meta.variant}
          className={status === 'unconfigured' ? 'border-dashed border-destructive/50' : undefined}
        >
          {status === 'running' && (
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
          )}
          {meta.label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{meta.explain}</TooltipContent>
    </Tooltip>
  )
}

/* ─── row actions ──────────────────────────────────────────────────────────── */

function RowActions({
  sim,
  busy,
  disabled,
  onConfigure,
  onBusy,
}: {
  sim: SimRow
  busy: boolean
  disabled: boolean
  onConfigure: () => void
  onBusy: (key: string | null) => void
}) {
  const router = useRouter()
  const running = sim.status === 'running'
  const playable = isPlayable(sim)

  async function control(action: 'start' | 'stop') {
    onBusy(rowKey(sim))
    try {
      await mutate(sim, 'POST', { action })
      toast.success(action === 'start' ? `${label(sim)} started` : `${label(sim)} stopped`)
      router.refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'that did not work')
    } finally {
      onBusy(null)
    }
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <Button variant="outline" size="sm" onClick={onConfigure} disabled={disabled}>
        <Settings2Icon /> Configure
      </Button>

      {running ? (
        <Button variant="outline" size="sm" onClick={() => control('stop')} disabled={disabled}>
          {busy ? <Loader2Icon className="animate-spin" /> : <SquareIcon />} Stop
        </Button>
      ) : playable ? (
        <Button size="sm" onClick={() => control('start')} disabled={disabled}>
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
    </div>
  )
}

/* ─── config dialog ────────────────────────────────────────────────────────── */


/** Matches the server's `DECIMAL` in the configure route and `numeric(12,4)` in the schema. */
const DECIMAL = /^\d{1,8}(\.\d{1,4})?$/

/** Everything this dialog can change, in one object so "has anything changed" is one comparison. */
interface Draft {
  model: string
  budget: string
  pace: string
  profile: string
  goals: string
  routine: string
}

const draftOf = (sim: SimRow): Draft => ({
  model: sim.model ?? '',
  budget: sim.budgetUsd ?? '',
  pace: sim.minResponseIntervalS === null ? '' : String(sim.minResponseIntervalS),
  profile: sim.profile ?? '',
  goals: sim.goals ?? '',
  routine: sim.routine ?? '',
})

/**
 * A textarea cannot hold NULL, so every cleared field arrives here as `''` — and `''` must not be
 * what gets stored. lib/prompts.ts emits each layer only when its text is non-empty, so an empty
 * string and a NULL produce the same prompt, but only NULL reads back as "unset". Store one of
 * them, and it has to be the one that means absent.
 */
const orNull = (text: string): string | null => text.trim() || null

function ConfigDialog({ sim, onClose }: { sim: SimRow; onClose: () => void }) {
  const router = useRouter()
  // The dialog is remounted per Sim (see `key` at the call site), so the pristine copy is captured
  // once here. Re-deriving it from `sim` on every render would make the 10s poll erase the dirty
  // markers under someone mid-sentence.
  const [initial] = React.useState(() => draftOf(sim))
  const [draft, setDraft] = React.useState(initial)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }))
  }

  const changed = (key: keyof Draft) => draft[key] !== initial[key]
  const settingsDirty = changed('model') || changed('budget') || changed('pace')
  const soulDirty = changed('profile') || changed('goals') || changed('routine')
  const dirty = settingsDirty || soulDirty

  const budget = draft.budget.trim()
  const budgetValid = budget === '' || DECIMAL.test(budget)
  const pace = draft.pace.trim()
  const paceValid = pace === '' || (/^\d{1,5}$/.test(pace) && Number(pace) >= 1)
  // No model is a legitimate thing to save. Meeting a Sim and writing down who it is, before
  // deciding what it costs to run it, is the normal order — and the row is already `unconfigured`,
  // so nothing is lost. Removing a model from a RUNNING Sim is the dangerous case, and the server
  // refuses that with a 409 the catch below puts on screen.
  const canSave = dirty && budgetValid && paceValid && !saving

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      await mutate(sim, 'PATCH', {
        model: orNull(draft.model),
        // `provider` names the credential set and the base URL lib/llm.ts will use. It is not
        // exposed as a field because every model reachable through the default endpoint is an
        // OpenRouter slug; sending the default explicitly keeps the row from being left with a
        // model and a null provider, which would fail only later, on the event path.
        provider: sim.provider ?? 'openrouter',
        // A STRING, always — PORTING.md A1. `Number(budget)` here would be the natural thing to
        // write and would put money through a float before it ever reached the database.
        budgetUsd: orNull(draft.budget),
        minResponseIntervalS: pace === '' ? null : Number(pace),
        profile: orNull(draft.profile),
        goals: orNull(draft.goals),
        routine: orNull(draft.routine),
      })
      toast.success(`${label(sim)} saved`)
      router.refresh()
      onClose()
    } catch (e) {
      // Inline AND a toast. A toast is the wrong place to lose the news that several paragraphs of
      // writing did not save: it fades while the person is still reading, leaving a dialog that
      // looks exactly like a successful one.
      const message = e instanceof Error ? e.message : 'could not save'
      setError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      // A profile is prose. Dropping it because of a stray click on the backdrop is the only real
      // harm this dialog can do to someone, so an edited form does not close that way. Escape and
      // Cancel still do — this stops accidents, it does not trap anybody.
      disablePointerDismissal={dirty}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={save} className="contents">
          <DialogHeader>
            <DialogTitle>{label(sim)}</DialogTitle>
            <DialogDescription>
              <span className="font-mono text-xs">
                {sim.playerId} · {sim.simId}
              </span>
            </DialogDescription>
          </DialogHeader>

          <Tabs defaultValue="settings">
            <TabsList className="w-full">
              {/* The dot matters because only one panel is on screen: without it, an edit made on
                  the other tab is invisible and the "Unsaved changes" line looks like a bug. */}
              <TabsTrigger value="settings">
                Model &amp; Budget
                {settingsDirty && <DirtyDot />}
              </TabsTrigger>
              <TabsTrigger value="soul">
                Soul
                {soulDirty && <DirtyDot />}
              </TabsTrigger>
            </TabsList>

            <TabsContent
              value="settings"
              className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto py-3"
            >
              <div className="flex flex-col gap-2">
                <Label htmlFor="model">Model</Label>
                <Input
                  id="model"
                  value={draft.model}
                  onChange={(e) => set('model', e.target.value)}
                  placeholder="e.g. anthropic/claude-sonnet-4.5"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
                {draft.model.trim() === '' ? (
                  <p className="text-xs text-muted-foreground">
                    No model, so this Sim will not act. You can still write its Soul now and pick
                    one later.
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Any model slug your provider serves. Free text on purpose — the endpoint is
                    OpenAI-compatible, so new models work without a change here.
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="pace">Tempo — min seconds between responses (optional)</Label>
                <Input
                  id="pace"
                  value={draft.pace}
                  onChange={(e) => set('pace', e.target.value)}
                  placeholder="no pacing"
                  inputMode="numeric"
                  autoComplete="off"
                  aria-invalid={!paceValid}
                  className="font-mono text-xs"
                />
                <p className="text-xs text-muted-foreground">
                  {paceValid
                    ? 'Events arriving sooner than this are skipped, not queued. Leave empty to react to everything.'
                    : 'Whole seconds, 1 or more — or empty for no pacing.'}
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="budget">Budget (USD, optional)</Label>
                <Input
                  id="budget"
                  value={draft.budget}
                  onChange={(e) => set('budget', e.target.value)}
                  placeholder="unlimited"
                  inputMode="decimal"
                  autoComplete="off"
                  aria-invalid={!budgetValid}
                  className="font-mono text-xs"
                />
                {budgetValid ? (
                  <p className="text-xs text-muted-foreground">
                    Leave empty for no cap. Stored exactly as typed.
                  </p>
                ) : (
                  <p className="text-xs text-destructive">
                    Use a plain decimal, like 5 or 12.5000 — at most 4 decimal places.
                  </p>
                )}
              </div>


              {sim.status === 'unconfigured' && (
                <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
                  Saving a model moves this Sim to <span className="font-medium">ready</span>. It
                  still will not act until you press Start.
                </p>
              )}
            </TabsContent>

            <TabsContent
              value="soul"
              className="flex max-h-[60vh] flex-col gap-5 overflow-y-auto py-3"
            >
              <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
                Who this Sim <span className="font-medium text-foreground">is</span>. Every word
                below goes into the model&rsquo;s prompt on every turn. Its age, traits, career,
                skills, relationships, mood and needs do not belong here — the game sends those live
                with each event, and anything you type about them would only go stale. Leave a field
                empty and its section is left out of the prompt entirely.
              </p>

              <SoulField
                id="soul-profile"
                title="Profile — who they are"
                hint="Prose, not a form. Seeded from the game the first time this Sim was seen, and yours from then on: the game never writes over it. Appended to the CHARACTER SHEET block, underneath the live facts."
                placeholder={
                  'Bianca grew up two streets from here and never quite left. Warmer than she ' +
                  'lets on, collects other people’s problems, cannot walk past a piano ' +
                  'without sitting down at it. She moved in after her sister’s wedding and ' +
                  'still has not unpacked the last two boxes.'
                }
                className="min-h-40"
                value={draft.profile}
                onChange={(next) => set('profile', next)}
              />

              <SoulField
                id="soul-goals"
                title="Goals — what they want out of a life"
                hint="Direction, not a to-do list. This and Routine are joined into the GOALS & ROUTINE block, which is what the Sim steers by when it decides what to do next."
                placeholder={
                  'Get good enough at the piano to play in front of people without hating it. ' +
                  'Stop letting Marcus talk her out of things. Work out whether she actually ' +
                  'wants children or only assumes she should.'
                }
                className="min-h-28"
                value={draft.goals}
                onChange={(next) => set('goals', next)}
              />

              <SoulField
                id="soul-routine"
                title="Routine — their daily rhythm"
                hint="When they get up, what an ordinary day looks like, what they never skip. Sits in the same GOALS & ROUTINE block, right after the goals."
                placeholder={
                  'Up late, coffee before anyone is allowed to speak to her. Practises in the ' +
                  'afternoon when the house is empty. Cooks properly on Sundays and eats standing ' +
                  'up the rest of the week. Never in bed before 1am.'
                }
                className="min-h-28"
                value={draft.routine}
                onChange={(next) => set('routine', next)}
              />
            </TabsContent>
          </Tabs>

          {error !== null && (
            <p
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
            >
              {error}
            </p>
          )}

          <DialogFooter className="sm:items-center sm:justify-between">
            {dirty ? (
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                <DirtyDot />
                Unsaved changes
              </span>
            ) : (
              <span />
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
              <Button type="submit" disabled={!canSave}>
                {saving && <Loader2Icon className="animate-spin" />} Save
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const DirtyDot = () => (
  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label="unsaved changes" />
)

/** One of the three soul fields. Prose, so the box is sized for paragraphs and grows with them. */
function SoulField({
  id,
  title,
  hint,
  placeholder,
  className,
  value,
  onChange,
}: {
  id: string
  title: string
  hint: string
  placeholder: string
  className: string
  value: string
  onChange: (next: string) => void
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{title}</Label>
      <p className="text-xs text-muted-foreground">{hint}</p>
      <Textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        // The placeholder is an example rather than an instruction: "Describe the Sim" teaches
        // nobody what register to write in, and this field only works if it is written in prose.
        placeholder={placeholder}
        className={className}
      />
    </div>
  )
}

/* ─── plumbing ─────────────────────────────────────────────────────────────── */

const label = (s: SimRow) => s.simName ?? `${s.playerId}/${s.simId}`

/** Ids are arbitrary strings from the game — encode them, or a Sim whose id contains a slash
 *  addresses a different route entirely. */
async function mutate(sim: SimRow, method: 'PATCH' | 'POST', body: unknown): Promise<void> {
  const url = `/api/control/sims/${encodeURIComponent(sim.playerId)}/${encodeURIComponent(sim.simId)}`
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.ok) return

  // The server's refusals are written to be read by a person ("pick a model before starting this
  // Sim"), so surface them rather than a status code.
  const detail: unknown = await res.json().catch(() => null)
  const message =
    typeof detail === 'object' && detail !== null && 'error' in detail
      ? String((detail as { error: unknown }).error)
      : `request failed (${res.status})`
  throw new Error(message)
}

function EmptyState() {
  return (
    <div className="rounded-xl border border-dashed p-10 text-center">
      <h2 className="font-heading text-base font-medium">No Sims yet</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
        Start The Sims 4 with the mod installed and load a household — Sims register themselves on
        their first event.
      </p>
      <p className="mx-auto mt-3 max-w-md text-xs text-muted-foreground">
        This page refreshes on its own, so they will appear here as they arrive.
      </p>
    </div>
  )
}

/* ─── last seen ────────────────────────────────────────────────────────────── */

function LastSeen({ iso }: { iso: string | null }) {
  /**
   * This is a Client Component, so it is server-rendered too, and the first client render has to
   * match that HTML exactly. "4 minutes ago" is computed from `Date.now()` and would differ
   * between the two, so the initial value is the deterministic UTC stamp and the relative label
   * only takes over after mount.
   */
  const [text, setText] = React.useState(() => absolute(iso))

  React.useEffect(() => {
    if (iso === null) return
    const tick = () => setText(relative(iso))
    tick()
    const id = setInterval(tick, 30_000)
    return () => clearInterval(id)
  }, [iso])

  if (iso === null) return <span className="text-muted-foreground">—</span>
  return (
    <time dateTime={iso} title={absolute(iso)} className="text-xs text-muted-foreground">
      {text}
    </time>
  )
}

function absolute(iso: string | null): string {
  if (iso === null) return '—'
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function relative(iso: string): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return iso
  const seconds = Math.round((Date.now() - at) / 1000)
  if (seconds < 0) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}
