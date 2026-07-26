/**
 * The life page's two tabs, as plain links.
 *
 * Not a client Tabs widget: the tab is `?tab=`, so it is bookmarkable, shareable, survives a reload,
 * and lets the page keep fetching only what the open tab actually shows. That is the same rule every
 * other control on this surface follows — all navigation state is in the URL, and the page stays one
 * server render with no client store.
 *
 * Switching to INFO clears `?turn=`: a selected turn belongs to the turns tab, and leaving it in the
 * URL would make a bare `?turn=` link (which implies the turns tab) contradict `?tab=info`.
 */
import Link from 'next/link'

import { lifeQueryHref } from './routes'

export type LifeTab = 'info' | 'turns'

const TABS: { id: LifeTab; label: string; hint: string }[] = [
  { id: 'info', label: 'Info', hint: 'Identity, lifetime totals, the minimap and everything this Sim has written down.' },
  { id: 'turns', label: 'Turns', hint: 'The narrated chain, with each turn opening beside the list.' },
]

export function LifeTabs({
  householdId,
  simId,
  params,
  active,
  turnCount,
}: {
  householdId: string
  simId: string
  params: Record<string, string | undefined>
  active: LifeTab
  /** Shown on the turns tab so the size of the life is visible before opening it. */
  turnCount: string
}) {
  return (
    <div className="flex items-center gap-1 border-b">
      {TABS.map((tab) => {
        const selected = tab.id === active
        return (
          <Link
            key={tab.id}
            href={lifeQueryHref(
              householdId,
              simId,
              params,
              // Entering INFO drops the selection rather than hiding an open panel in the URL.
              tab.id === 'info' ? { tab: null, turn: null } : { tab: 'turns' },
            )}
            title={tab.hint}
            aria-current={selected ? 'page' : undefined}
            className={[
              '-mb-px border-b-2 px-3 py-2 text-sm outline-none transition-colors',
              selected
                ? 'border-primary font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
            ].join(' ')}
          >
            {tab.label}
            {tab.id === 'turns' && (
              <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">{turnCount}</span>
            )}
          </Link>
        )
      })}
    </div>
  )
}
