/**
 * Shell for the control plane — the screens a human uses to decide which Sims are alive.
 *
 * `(control)` is a route group, so it adds no URL segment: the pages below are `/sims` and
 * `/settings`. A Sim's life timeline hangs off `/sims`, reached from a Sim row — there is no such
 * thing as a life without a Sim, so it needs no nav entry of its own.
 *
 * ─── THE AUTH GATE LIVES HERE, NOT ON EACH PAGE ─────────────────────────────
 * Every route under this layout is behind one check. It was previously per-page, and only `/sims`
 * had implemented it — so `/settings`, which mints the mod's API key and holds the provider
 * credential, rendered for anyone who typed the URL. Its fetches 401'd, which made it look
 * defended while the page itself was not, and the next page added would have inherited the same
 * hole by default.
 *
 * A layout gate inverts that: a new page under `(control)` is protected unless someone
 * deliberately moves it out.
 *
 * `TooltipProvider` lives here rather than in the root layout because the tooltips that matter in
 * this app are the ones explaining why an action is unavailable, and they all render under this
 * shell. Base UI's provider only shares open/close timing, so it is safe to scope.
 */
import { headers } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'

import { Toaster } from '../../components/ui/sonner'
import { TooltipProvider } from '../../components/ui/tooltip'
import { getSessionUser } from '../../lib/better-auth'
import { SessionBar } from './session-bar'

export default async function ControlLayout({
  children,
}: {
  children: ReactNode
}): Promise<React.JSX.Element> {
  // UNCONDITIONAL. There is no deployment without accounts: every Sim, API key and provider
  // credential is scoped to `auth_user.id`. This used to be conditional on `authRequired()`, and
  // when that was false the page rendered for anyone while every control returned an error —
  // the page gate and the API gate disagreeing about whether the deployment had users.
  const userId = await getSessionUser(
    new Request('http://control.local/', { headers: await headers() }),
  )
  if (userId === null) redirect('/sign-in?next=/sims')

  return (
    <TooltipProvider>
      <div className="min-h-svh bg-background text-foreground">
        <header className="border-b">
          <div className="mx-auto flex w-full max-w-6xl items-center gap-3 px-6 py-3">
            <span className="h-7 font-heading text-lg font-medium">Sims4AI</span>
            <nav className="ml-4 flex items-center gap-3 text-xs">
              <Link href="/sims" className="text-muted-foreground hover:text-foreground">Sims</Link>
              <Link href="/settings" className="text-muted-foreground hover:text-foreground">Settings</Link>
            </nav>
            <SessionBar />
          </div>
        </header>
        <main className="mx-auto w-full max-w-6xl px-6 py-8">{children}</main>
      </div>
      <Toaster />
    </TooltipProvider>
  )
}
