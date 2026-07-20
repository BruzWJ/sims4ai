/**
 * Who you are signed in as, and the way out.
 *
 * A control plane whose Sims are scoped to an account has to show WHICH account, or the most
 * common failure is invisible: signing in as one user while the mod's API key belongs to another
 * produces an empty Sim list and no error anywhere. Rendering the email turns that into something
 * a person can notice.
 *
 * Renders nothing at all when auth is not configured — a single-user local install has no account
 * to display, and a dangling "Sign out" that does nothing is worse than no control.
 */
'use client'

import { useRouter } from 'next/navigation'

import { Button } from '../../components/ui/button'
import { signOut, useSession } from '../../lib/auth-client'

export function SessionBar(): React.JSX.Element | null {
  const router = useRouter()
  const { data, isPending } = useSession()

  // `isPending` covers the first paint; rendering "Sign in" underneath a valid session for a
  // moment would make a signed-in user think they had been logged out.
  if (isPending) return null
  if (!data?.user) return null

  return (
    <div className="ml-auto flex items-center gap-3">
      <span className="text-xs text-muted-foreground">{data.user.email}</span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          void signOut().then(() => {
            router.push('/sign-in')
            router.refresh()
          })
        }}
      >
        Sign out
      </Button>
    </div>
  )
}
