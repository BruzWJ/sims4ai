/**
 * The Sim's control status as a Server-Component badge. The roster's version leans on a client
 * Tooltip; the life surface renders on the server, so the explanation rides the native `title`.
 */
import { Badge } from '../ui/badge'

const STATUS: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive'; explain: string }> = {
  unconfigured: {
    label: 'unconfigured', variant: 'destructive',
    explain: 'No model chosen. This Sim will not act until it is configured and started.',
  },
  paused: {
    label: 'paused', variant: 'secondary',
    explain: 'Configured but inert — you are playing it yourself; nothing is sent or recorded.',
  },
  enabled: {
    label: 'enabled', variant: 'default',
    explain: 'Living its own life, and spending against its budget.',
  },
}

export function SimStatusBadge({ status }: { status: string }) {
  const meta = STATUS[status] ?? { label: status, variant: 'secondary' as const, explain: '' }
  return (
    <Badge
      variant={meta.variant}
      className={status === 'unconfigured' ? 'border-dashed border-destructive/50' : undefined}
      title={meta.explain || undefined}
    >
      {status === 'enabled' && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
      {meta.label}
    </Badge>
  )
}
