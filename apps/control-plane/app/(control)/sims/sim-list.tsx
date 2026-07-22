'use client'

/**
 * The Sim table and its controls.
 *
 * Two rules shape this file, both from ARCHITECTURE.md §9 — a Sim nobody configured must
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
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { useRouter } from 'next/navigation'
import {
  CheckIcon,
  ChevronDownIcon,
  Loader2Icon,
  PlayIcon,
  Settings2Icon,
  SquareIcon,
} from 'lucide-react'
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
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
  /** Decimal STRING — ARCHITECTURE.md §7. Never parse this into a number to display it. */
  budgetUsd: string | null
  maxLlmCallsPerHour: number | null
  minResponseIntervalS: number | null
  memoryFlushIntervalDays: number
  soulReflectionIntervalDays: number
  /** The agent-written soul. NULL means the Sim has not written about itself yet. */
  soul: string | null
  lastSeenIso: string | null
  modHealth: { healthy: boolean; updatedAtIso: string; detail: string | null } | null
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
   * Household synchronization happens on zone load, independently of this page's render. Without
   * a poll, an operator can load a household and keep staring at a stale empty table.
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
   * Sims whose household the game cannot name collect under one trailing group rather than
   * vanishing.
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
              <TableHead>Mod health</TableHead>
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
                      Number would round money for no reason at all — ARCHITECTURE.md §7. */}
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
                  <ModHealth health={sim.modHealth} />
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
  paused: {
    label: 'paused',
    explain:
      'Set up, but nobody is living it. Play this Sim yourself exactly as you would with the mod ' +
      'absent — nothing is sent, nothing is recorded.',
    variant: 'secondary',
  },
  enabled: {
    label: 'enabled',
    explain: 'Living its own life, and spending against its budget.',
    variant: 'default',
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
          {status === 'enabled' && (
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
          )}
          {meta.label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{meta.explain}</TooltipContent>
    </Tooltip>
  )
}

function ModHealth({ health }: { health: SimRow['modHealth'] }) {
  if (health === null) return <span className="text-muted-foreground">not reported</span>
  const explanation = health.healthy
    ? `All required hooks healthy · ${health.updatedAtIso}`
    : `${health.detail ?? 'A required in-game hook is unhealthy'} · ${health.updatedAtIso}`
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>
        <Badge variant={health.healthy ? 'outline' : 'destructive'}>
          {health.healthy ? 'healthy' : 'unhealthy'}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{explanation}</TooltipContent>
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
  const running = sim.status === 'enabled'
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
  memoryDays: string
  soulDays: string
}

const draftOf = (sim: SimRow): Draft => ({
  model: sim.model ?? '',
  budget: sim.budgetUsd ?? '',
  pace: sim.minResponseIntervalS === null ? '' : String(sim.minResponseIntervalS),
  memoryDays: String(sim.memoryFlushIntervalDays),
  soulDays: String(sim.soulReflectionIntervalDays),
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
  const settingsDirty = Object.keys(draft).some((key) => changed(key as keyof Draft))
  const dirty = settingsDirty

  const budget = draft.budget.trim()
  const budgetValid = budget === '' || DECIMAL.test(budget)
  const pace = draft.pace.trim()
  const paceValid = pace === '' || (/^\d{1,5}$/.test(pace) && Number(pace) >= 1)
  const memoryDays = draft.memoryDays.trim()
  const soulDays = draft.soulDays.trim()
  const intervalValid = (value: string) => /^\d{1,5}$/.test(value)
    && Number(value) >= 1 && Number(value) <= 10_000
  const memoryDaysValid = intervalValid(memoryDays)
  const soulDaysValid = intervalValid(soulDays)
  // No model is a legitimate thing to save. Meeting a Sim and writing down who it is, before
  // deciding what it costs to run it, is the normal order — and the row is already `unconfigured`,
  // so nothing is lost. Removing a model from a RUNNING Sim is the dangerous case, and the server
  // refuses that with a 409 the catch below puts on screen.
  const canSave = dirty && budgetValid && paceValid
    && memoryDaysValid && soulDaysValid && !saving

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
        // A STRING, always — ARCHITECTURE.md §7. `Number(budget)` here would be the natural thing to
        // write and would put money through a float before it ever reached the database.
        budgetUsd: orNull(draft.budget),
        minResponseIntervalS: pace === '' ? null : Number(pace),
        memoryFlushIntervalDays: Number(memoryDays),
        soulReflectionIntervalDays: Number(soulDays),
        // No soul: it is the Sim's. The form shows it read-only and the route refuses it.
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
              <TabsTrigger value="soul">Soul</TabsTrigger>
            </TabsList>

            <TabsContent
              value="settings"
              className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto py-3"
            >
              <div className="flex flex-col gap-2">
                <Label htmlFor="model">Model</Label>
                {sim.provider === null || sim.provider === 'openrouter' ? (
                  <OpenRouterModelField
                    value={draft.model}
                    onValueChange={(value) => set('model', value)}
                  />
                ) : (
                  <>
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
                        No model, so this Sim will not act. You can still write its Soul now and
                        pick one later.
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Any model slug served by the configured {sim.provider} provider.
                      </p>
                    )}
                  </>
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

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="memory-days">Memory window (Sim-days)</Label>
                  <Input
                    id="memory-days"
                    value={draft.memoryDays}
                    onChange={(event) => set('memoryDays', event.target.value)}
                    inputMode="numeric"
                    autoComplete="off"
                    aria-invalid={!memoryDaysValid}
                    className="font-mono text-xs"
                  />
                  <p className={memoryDaysValid ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>
                    {memoryDaysValid
                      ? 'How often recent life is compressed into a period memory.'
                      : 'Enter 1–10,000 whole Sim-days.'}
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="soul-days">Soul reflection (Sim-days)</Label>
                  <Input
                    id="soul-days"
                    value={draft.soulDays}
                    onChange={(event) => set('soulDays', event.target.value)}
                    inputMode="numeric"
                    autoComplete="off"
                    aria-invalid={!soulDaysValid}
                    className="font-mono text-xs"
                  />
                  <p className={soulDaysValid ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>
                    {soulDaysValid
                      ? 'Independent cadence for amending the Sim’s self-understanding.'
                      : 'Enter 1–10,000 whole Sim-days.'}
                  </p>
                </div>
              </div>


              {sim.status === 'unconfigured' && (
                <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
                  Saving a model moves this Sim to <span className="font-medium">paused</span>. It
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
                below is written by the Sim itself, not by you. You are reading who it has decided
                it is and what it has decided it wants — a soul a researcher wrote would not be
                evidence of anything the model did.
              </p>

              <SoulField
                id="soul-self"
                title="Soul — who it has decided it is"
                hint="The Sim rewrites this about once a week of its own life. It never restates the traits, likes or career the game supplies — those render live in the character sheet. This is what it has concluded about itself."
                value={sim.soul ?? ''}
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

/* ─── OpenRouter model catalog ────────────────────────────────────────────── */

interface OpenRouterModel {
  id: string
  name: string
}

interface ModelOption extends OpenRouterModel {
  kind: 'catalog' | 'current' | 'none'
}

interface CatalogFailure {
  message: string
  hint: string | null
}

class ModelCatalogError extends Error {
  constructor(
    message: string,
    readonly hint: string | null,
  ) {
    super(message)
    this.name = 'ModelCatalogError'
  }
}

const NO_MODEL: ModelOption = {
  id: '',
  name: 'No model',
  kind: 'none',
}

function OpenRouterModelField({
  value,
  onValueChange,
}: {
  value: string
  onValueChange: (value: string) => void
}) {
  const [models, setModels] = React.useState<OpenRouterModel[]>([])
  const [catalogState, setCatalogState] = React.useState<'loading' | 'ready' | 'failed'>(
    'loading',
  )
  const [failure, setFailure] = React.useState<CatalogFailure | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  // The catalog replaces `items` asynchronously. Keeping the query controlled prevents Base UI
  // from restoring the selected label over text that is already being searched.
  const [inputValue, setInputValue] = React.useState(value)
  const hintId = React.useId()
  const inputRef = React.useRef<HTMLInputElement>(null)

  // This component only mounts with the Configure dialog, so opening the dialog starts the
  // request. Retrying changes only request state: the selected draft belongs to the parent form
  // and is deliberately never cleared here.
  React.useEffect(() => {
    const controller = new AbortController()

    void fetch('/api/control/models', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        const detail: unknown = await response.json().catch(() => null)
        if (!response.ok) throw catalogFailure(detail, response.status)
        if (!isModelCatalog(detail)) {
          throw new ModelCatalogError('The model catalog returned an invalid response.', null)
        }
        if (controller.signal.aborted) return

        setModels(detail.models)
        setCatalogState('ready')
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setFailure(
          reason instanceof ModelCatalogError
            ? { message: reason.message, hint: reason.hint }
            : { message: 'Could not load OpenRouter models.', hint: 'Try again in a moment.' },
        )
        setCatalogState('failed')
      })

    return () => controller.abort()
  }, [attempt])

  const options = React.useMemo<ModelOption[]>(() => {
    const catalog = models.map<ModelOption>((model) => ({ ...model, kind: 'catalog' }))
    if (value === '' || catalog.some((model) => model.id === value)) return [NO_MODEL, ...catalog]

    // Existing custom and delisted slugs remain concrete selectable items, including before (or
    // when) the catalog request finishes.
    const current: ModelOption = {
      id: value,
      name: value,
      kind: 'current',
    }
    return [NO_MODEL, current, ...catalog]
  }, [models, value])

  // Keep the controlled selection stable while the catalog replaces `items`; equal ids should not
  // look like a new selection merely because a friendly catalog name arrived.
  const selected = React.useMemo<ModelOption | null>(
    () =>
      value === ''
        ? null
        : {
            id: value,
            name: value,
            kind: 'current',
          },
    [value],
  )
  const currentMissing =
    catalogState === 'ready' && value !== '' && !models.some((model) => model.id === value)

  function retryCatalog() {
    // The Retry button disappears in the loading state; move focus to the picker that remains
    // mounted before changing state so keyboard and screen-reader focus is not dropped.
    inputRef.current?.focus()
    setCatalogState('loading')
    setFailure(null)
    setAttempt((current) => current + 1)
  }

  return (
    <>
      <ComboboxPrimitive.Root<ModelOption>
        items={options}
        value={selected}
        inputValue={inputValue}
        onInputValueChange={(next) => setInputValue(next)}
        onValueChange={(model) => {
          // Clearing the search box emits null; it is a query edit, not a request to erase the
          // saved model. The explicit “No model” item carries id '' and is the only clear action.
          if (model !== null) onValueChange(model.id)
        }}
        itemToStringLabel={(model) => model.name}
        itemToStringValue={(model) => model.id}
        isItemEqualToValue={(model, selectedModel) => model.id === selectedModel.id}
        filter={modelMatches}
        autoHighlight={false}
      >
        <ComboboxPrimitive.InputGroup className="flex h-8 w-full items-center rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30">
          <ComboboxPrimitive.Input
            ref={inputRef}
            id="model"
            aria-describedby={hintId}
            placeholder="Search OpenRouter models…"
            autoComplete="off"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent px-2.5 py-1 font-mono text-xs outline-none placeholder:font-sans placeholder:text-muted-foreground"
          />
          <ComboboxPrimitive.Trigger
            aria-label="Open model list"
            className="flex size-8 shrink-0 items-center justify-center rounded-r-lg text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <ChevronDownIcon className="size-4" aria-hidden />
          </ComboboxPrimitive.Trigger>
        </ComboboxPrimitive.InputGroup>

        <ComboboxPrimitive.Portal>
          <ComboboxPrimitive.Positioner
            side="bottom"
            sideOffset={4}
            align="start"
            className="isolate z-50"
          >
            <ComboboxPrimitive.Popup className="max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) overflow-y-auto rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95">
              {catalogState === 'loading' && (
                <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
                  Loading OpenRouter models…
                </p>
              )}
              {catalogState === 'failed' && (
                <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
                  The model catalog is unavailable. Close the list to retry below.
                </p>
              )}
              {catalogState === 'ready' && models.length === 0 && (
                <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
                  No compatible models are available to this key.
                </p>
              )}
              <ComboboxPrimitive.Empty className="p-3 text-center text-xs text-muted-foreground">
                No models match that search.
              </ComboboxPrimitive.Empty>
              <ComboboxPrimitive.List className="max-h-72 p-1">
                {(model: ModelOption, index: number) => (
                  <ComboboxPrimitive.Item
                    key={`${model.kind}:${model.id}`}
                    value={model}
                    index={index}
                    className="relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-sm outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        {model.kind === 'current'
                          ? catalogState === 'ready'
                            ? 'Current model (not in catalog)'
                            : 'Current model'
                          : model.name}
                      </span>
                      {model.id !== '' && (
                        <span className="block truncate font-mono text-[11px] text-muted-foreground">
                          {model.id}
                        </span>
                      )}
                    </span>
                    <ComboboxPrimitive.ItemIndicator className="absolute right-2 flex size-4 items-center justify-center">
                      <CheckIcon className="size-4" aria-hidden />
                    </ComboboxPrimitive.ItemIndicator>
                  </ComboboxPrimitive.Item>
                )}
              </ComboboxPrimitive.List>
            </ComboboxPrimitive.Popup>
          </ComboboxPrimitive.Positioner>
        </ComboboxPrimitive.Portal>
      </ComboboxPrimitive.Root>

      <div id={hintId} className="text-xs text-muted-foreground">
        {catalogState === 'loading' && (
          <p role="status" className="flex items-center gap-1.5">
            <Loader2Icon className="size-3 animate-spin" aria-hidden /> Loading OpenRouter models…
          </p>
        )}
        {catalogState === 'ready' && models.length === 0 && (
          <p role="status">
            OpenRouter returned no models compatible with Sims4AI text and tool calls.
          </p>
        )}
        {catalogState === 'ready' && models.length > 0 && value === '' && (
          <p>
            No model, so this Sim will not act. Search {models.length.toLocaleString()} compatible
            models by name or slug.
          </p>
        )}
        {catalogState === 'ready' && models.length > 0 && value !== '' && (
          <p>
            Selected <span className="font-mono text-foreground">{value}</span>.{' '}
            {currentMissing
              ? 'It is not in the current catalog, but remains available to preserve this configuration.'
              : 'Search by model name or OpenRouter slug.'}
          </p>
        )}
        {catalogState === 'failed' && failure !== null && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-destructive"
          >
            <span>
              <span className="block">{failure.message}</span>
              {failure.hint !== null && <span className="mt-0.5 block">{failure.hint}</span>}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={retryCatalog}
            >
              Retry
            </Button>
          </div>
        )}
      </div>
    </>
  )
}

function modelMatches(model: ModelOption, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase()
  if (needle === '') return true
  return (
    model.name.toLocaleLowerCase().includes(needle) ||
    model.id.toLocaleLowerCase().includes(needle)
  )
}

function isModelCatalog(value: unknown): value is { models: OpenRouterModel[] } {
  if (typeof value !== 'object' || value === null || !('models' in value)) return false
  return Array.isArray(value.models) && value.models.every(isOpenRouterModel)
}

function isOpenRouterModel(value: unknown): value is OpenRouterModel {
  if (typeof value !== 'object' || value === null) return false
  const model = value as Partial<OpenRouterModel>
  return (
    typeof model.id === 'string' &&
    model.id !== '' &&
    typeof model.name === 'string' &&
    model.name !== ''
  )
}

function catalogFailure(detail: unknown, status: number): ModelCatalogError {
  if (typeof detail === 'object' && detail !== null && 'error' in detail) {
    const error = detail.error
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const message = String(error.message)
      const hint = 'hint' in error && typeof error.hint === 'string' ? error.hint : null
      return new ModelCatalogError(message, hint)
    }
  }
  return new ModelCatalogError(
    `Could not load OpenRouter models (${status}).`,
    'Try again in a moment.',
  )
}

const DirtyDot = () => (
  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label="unsaved changes" />
)

/** One of the three soul fields. Prose, so the box is sized for paragraphs and grows with them. */
/**
 * READ-ONLY. The soul belongs to the Sim.
 *
 * These were editable textareas, which made the researcher a co-author of the personality the
 * experiment exists to observe — and a soul a human wrote is not evidence of anything a model did.
 * The Sim writes its own; this window shows what it currently believes about itself.
 *
 * Empty is the honest state for a new Sim: it has not lived long enough to have concluded
 * anything. The facts the GAME authored — traits, aspiration, likes, career — are never copied in
 * here; they render live in the character sheet, so this cannot drift out of step with them.
 */
function SoulField({
  id,
  title,
  hint,
  value,
}: {
  id: string
  title: string
  hint: string
  value: string
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{title}</Label>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {value.trim() === '' ? (
        <p
          id={id}
          className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground italic"
        >
          Nothing yet — this Sim has not written anything about itself.
        </p>
      ) : (
        <p id={id} className="rounded-lg border bg-muted/40 p-3 text-sm whitespace-pre-wrap">
          {value}
        </p>
      )}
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
        Start The Sims 4 with the mod installed and load a household. The roster sync will add
        every household member here.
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
