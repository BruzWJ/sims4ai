'use client'

/**
 * The per-Sim configuration dialog — model, tempo, budget, and the two memory cadences.
 *
 * It is mounted from two places and behaves identically in both: the roster card at /sims, and the
 * Sim's own life page. Nothing about it is roster-specific, which is the point — configuring a Sim
 * from the page where you are reading its life should not mean navigating away from that life.
 *
 * ARCHITECTURE.md §9: a Sim nobody configured must never spend a token. Saving with no model is a
 * legitimate thing to do — cadence and budget can be set while the Sim stays inert — so the form
 * allows it and the status note below spells out what saving a model does.
 */
import * as React from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { CheckIcon, ChevronDownIcon, Loader2Icon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'

import { Button } from '../ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { mutate } from './mutate'
import { simLabel, type SimSettings } from './settings'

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

const draftOf = (sim: SimSettings): Draft => ({
  model: sim.model ?? '',
  budget: sim.budgetUsd ?? '',
  pace: sim.minResponseIntervalSimMin === null ? '' : String(sim.minResponseIntervalSimMin),
  memoryDays: String(sim.memoryFlushIntervalDays),
  soulDays: String(sim.soulReflectionIntervalDays),
})

/** Empty optional settings are stored as NULL so they read back as unset. */
const orNull = (text: string): string | null => text.trim() || null

export function SimConfigDialog({ sim, onClose }: { sim: SimSettings; onClose: () => void }) {
  const router = useRouter()
  // Mounted per Sim (the call sites key it), so the pristine copy is captured once here.
  // Re-deriving it from `sim` on every render would make the roster's poll erase the dirty markers
  // under someone mid-sentence.
  const [initial] = React.useState(() => draftOf(sim))
  const [draft, setDraft] = React.useState(initial)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }))
  }

  const changed = (key: keyof Draft) => draft[key] !== initial[key]
  const dirty = Object.keys(draft).some((key) => changed(key as keyof Draft))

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
  // No model is a legitimate thing to save: cadence and budget can be configured first while an
  // unconfigured Sim remains inert. The server refuses removing a running Sim's model with a 409.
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
        minResponseIntervalSimMin: pace === '' ? null : Number(pace),
        memoryFlushIntervalDays: Number(memoryDays),
        soulReflectionIntervalDays: Number(soulDays),
        // No soul: it is the Sim's. The life page shows it, and the route refuses to write it.
      })
      toast.success(`${simLabel(sim)} saved`)
      router.refresh()
      onClose()
    } catch (e) {
      // Keep the error in the dialog after the toast fades.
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
      // A configuration is typed prose. Dropping it because of a stray click on the backdrop is the
      // only real harm this dialog can do to someone, so an edited form does not close that way.
      // Escape and Cancel still do — this stops accidents, it does not trap anybody.
      disablePointerDismissal={dirty}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={save} className="contents">
          <DialogHeader>
            <DialogTitle>{simLabel(sim)}</DialogTitle>
            <DialogDescription>
              <span className="font-mono text-xs">
                {sim.playerId} · {sim.simId}
              </span>
            </DialogDescription>
          </DialogHeader>

          <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto py-3">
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
                      No model, so this Sim will not act. You can save its other settings now and
                      choose a model later.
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
              <Label htmlFor="pace">
                Tempo — min sim-minutes between reactions (optional; ~1.5 real seconds each at
                normal speed, and a paused world doesn&apos;t count)
              </Label>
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
          </div>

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

  // This component only mounts with the configure dialog, so opening the dialog starts the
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
            <ComboboxPrimitive.Popup className="max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) overflow-y-auto rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[open]:animate-in data-[open]:fade-in-0 data-[open]:zoom-in-95 data-[closed]:animate-out data-[closed]:fade-out-0 data-[closed]:zoom-out-95">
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
