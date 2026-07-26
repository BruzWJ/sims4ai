'use client'

/**
 * The roster's self-refresh.
 *
 * Household synchronization happens on zone load, independently of any page render. Without a poll
 * an operator loads a household in the game and keeps staring at a roster that is still empty.
 *
 * ─── WHY THE HOLD EXISTS ────────────────────────────────────────────────────
 * `router.refresh()` re-renders the Server Components underneath whatever is open. A configure
 * dialog reads its pristine copy once, on mount, so a refresh landing mid-edit can reorder or
 * unmount the card the dialog belongs to while someone is typing in it. Any control that owns a
 * dialog or a mutation in flight takes a hold, and the poll skips its tick until the last one is
 * released.
 *
 * The counter is module state rather than context because the poller and the controls are separate
 * islands under a Server Component — there is no shared client tree to hang a provider on, and one
 * module instance per browser bundle is exactly the scope needed.
 */
import * as React from 'react'
import { useRouter } from 'next/navigation'

let holds = 0

/** Suspend the roster poll for as long as `active` is true. */
export function useRefreshHold(active: boolean): void {
  React.useEffect(() => {
    if (!active) return
    holds += 1
    return () => {
      holds -= 1
    }
  }, [active])
}

export function AutoRefresh({ everyMs = 10_000 }: { everyMs?: number }) {
  const router = useRouter()

  React.useEffect(() => {
    const id = setInterval(() => {
      // A background tab does not need a fresh roster, and a held one must not be disturbed.
      if (document.hidden || holds > 0) return
      router.refresh()
    }, everyMs)
    return () => clearInterval(id)
  }, [router, everyMs])

  return null
}
