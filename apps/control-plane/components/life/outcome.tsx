/**
 * How each decision OUTCOME reads in the timeline — the per-type rendering the research asked for,
 * declared once as a table instead of scattered across the row components.
 *
 * Three facts travel with every outcome and drive the whole L2 list:
 *  - `narrates` — does the turn have an authored, first-person account worth a quote block? `act`
 *    and `reflect` do; `drive` (survival autopilot) deliberately does NOT, so the row renders the
 *    bare act and never an empty quote (ARCHITECTURE §5: nothing synthetic is invented for it).
 *  - `suppressed` — is this one of the world-gates / platform refusals that COLLAPSE when they run
 *    consecutively? A timeline that hid them would lie about how much the model was allowed to act,
 *    so they are folded into one expandable chip, never dropped.
 *  - `explain` — a plain-language note surfaced via the native `title`, so a Server Component needs
 *    no client tooltip to say why a turn ended the way it did.
 */
import { Badge } from '../ui/badge'

type Variant = 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link'

export interface OutcomeMeta {
  label: string
  variant: Variant
  /** Dim the badge — the Sim barely lived this beat, or the platform (not the model) ended it. */
  dim: boolean
  /** Folds into the consecutive-collapse chip. Matches the task's demoted set exactly. */
  suppressed: boolean
  /** Has an authored account to quote. `drive` is false by design. */
  narrates: boolean
  explain: string
}

const REFUSAL = 'A server refusal — the platform, not the Sim, ended this turn.'

const CATALOG: Record<string, OutcomeMeta> = {
  act: {
    label: 'acted', variant: 'default', dim: false, suppressed: false, narrates: true,
    explain: 'The Sim chose an action, and the model authored the reason in its own voice.',
  },
  drive: {
    label: 'autopilot', variant: 'secondary', dim: false, suppressed: false, narrates: false,
    explain: 'Survival autopilot — a drive picked this. There is no authored reason to quote.',
  },
  reflect: {
    label: 'reflected', variant: 'outline', dim: false, suppressed: false, narrates: true,
    explain: 'The Sim spent the turn thinking about itself rather than acting, and wrote memory.',
  },
  noop: {
    label: 'no action', variant: 'ghost', dim: true, suppressed: false, narrates: false,
    explain: 'The model was asked and chose to do nothing this beat.',
  },
  no_actions: {
    label: 'no actions', variant: 'ghost', dim: true, suppressed: false, narrates: false,
    explain: 'The menu the game offered was empty — "chose nothing" and "nothing to choose" differ.',
  },
  rejected_action: {
    label: 'rejected', variant: 'outline', dim: true, suppressed: false, narrates: false,
    explain: 'The model named an action outside the offered set; it was rejected.',
  },
  loop_guard: {
    label: 'loop guard', variant: 'ghost', dim: true, suppressed: true, narrates: false,
    explain: 'The loop guard stopped a repeating action.',
  },
  error: {
    label: 'error', variant: 'destructive', dim: false, suppressed: false, narrates: false,
    explain: 'The turn failed.',
  },
  deduped: {
    label: 'deduped', variant: 'ghost', dim: true, suppressed: true, narrates: false,
    explain: 'A duplicate of an event already being handled.',
  },
  off_lot: {
    label: 'off-lot', variant: 'ghost', dim: true, suppressed: true, narrates: false,
    explain: 'The Sim was off the active lot when the event arrived.',
  },
  fast_forward: {
    label: 'fast-forward', variant: 'ghost', dim: true, suppressed: true, narrates: false,
    explain: 'The game was fast-forwarding time.',
  },
  budget: {
    label: 'budget', variant: 'destructive', dim: true, suppressed: false, narrates: false,
    explain: `${REFUSAL} It was over budget.`,
  },
  no_lease: {
    label: 'no lease', variant: 'destructive', dim: true, suppressed: true, narrates: false,
    explain: `${REFUSAL} It could not take the decision lease.`,
  },
  capacity: {
    label: 'capacity', variant: 'destructive', dim: true, suppressed: true, narrates: false,
    explain: `${REFUSAL} The server was at capacity.`,
  },
  deadline: {
    label: 'deadline', variant: 'destructive', dim: true, suppressed: true, narrates: false,
    explain: `${REFUSAL} The turn passed its deadline.`,
  },
}

export function outcomeMeta(outcome: string): OutcomeMeta {
  return CATALOG[outcome] ?? {
    label: outcome, variant: 'ghost', dim: true, suppressed: false, narrates: false,
    explain: '',
  }
}

/**
 * Fill colour for an L0 grid / L1 minimap mark, keyed by outcome. Kept within the theme's `primary`
 * / `destructive` / `muted` tokens so it stays legible in both light and dark: acting reads as the
 * strong primary, world-gates fade into muted, refusals and errors are the destructive family.
 */
const CELL: Record<string, string> = {
  act: 'bg-primary/80',
  reflect: 'bg-primary/55',
  drive: 'bg-primary/35',
  noop: 'bg-muted-foreground/25',
  no_actions: 'bg-muted-foreground/25',
  rejected_action: 'bg-destructive/40',
  error: 'bg-destructive/70',
  budget: 'bg-destructive/40',
  no_lease: 'bg-destructive/30',
  capacity: 'bg-destructive/30',
  deadline: 'bg-destructive/30',
  deduped: 'bg-muted-foreground/15',
  off_lot: 'bg-muted-foreground/15',
  fast_forward: 'bg-muted-foreground/15',
  loop_guard: 'bg-muted-foreground/20',
}

export function outcomeCellClass(outcome: string): string {
  return CELL[outcome] ?? 'bg-muted-foreground/20'
}

export function OutcomeBadge({ outcome }: { outcome: string }) {
  const meta = outcomeMeta(outcome)
  return (
    <Badge
      variant={meta.variant}
      className={meta.dim ? 'opacity-70' : undefined}
      title={meta.explain || undefined}
    >
      {meta.label}
    </Badge>
  )
}

/* ─── the game's verdict on a dispatched action ─────────────────────────────── */

const DISPATCH: Record<string, { variant: Variant; explain: string }> = {
  dispatched: { variant: 'outline', explain: 'Sent to the game; no result reported yet.' },
  // agent.ts strips the action id/label at settlement when a pick ran nothing, so `opened` means
  // "drilled into its own choices", not "acted". It earns its own wording (turn panel §2).
  opened: { variant: 'secondary', explain: 'Opened its own choices — drilled in, ran nothing.' },
  acted: { variant: 'default', explain: 'The game confirmed the action ran.' },
  failed: { variant: 'destructive', explain: 'The game reported the action failed.' },
  gone: { variant: 'destructive', explain: 'The target was gone by the time it ran.' },
  unavailable: { variant: 'destructive', explain: 'The action was unavailable when it ran.' },
}

export function DispatchStatusPill({ status }: { status: string | null }) {
  if (status === null) return null
  const meta = DISPATCH[status] ?? { variant: 'outline' as Variant, explain: '' }
  return (
    <Badge variant={meta.variant} title={meta.explain || undefined}>
      {status}
    </Badge>
  )
}
