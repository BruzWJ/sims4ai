/**
 * `/sign-in` — create an account or sign in.
 *
 * One page for both, because the two forms differ by a single field and a deployment usually has
 * exactly one human. A separate `/sign-up` would double the surface to keep in step for no gain.
 *
 * Sims are scoped to `auth_user.id`, so this is the entry point to everything: without an account
 * there is no tenant, and without a tenant a registered Sim belongs to nobody.
 */
'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'

import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import { signIn, signUp } from '../../../lib/auth-client'

type Mode = 'sign-in' | 'sign-up'

function SignInForm(): React.JSX.Element {
  const router = useRouter()
  const params = useSearchParams()
  // Where to land afterwards. Relative paths only — an absolute one here would be an open
  // redirect: anyone could send `?next=https://evil.example` to a real, trusted sign-in page.
  const raw = params.get('next') ?? '/sims'
  const next = raw.startsWith('/') && !raw.startsWith('//') ? raw : '/sims'

  const [mode, setMode] = useState<Mode>('sign-in')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const canSubmit =
    email.trim() !== '' && password !== '' && (mode === 'sign-in' || name.trim() !== '') && !busy

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const result =
        mode === 'sign-in'
          ? await signIn.email({ email: email.trim(), password })
          : await signUp.email({ email: email.trim(), password, name: name.trim() })

      if (result.error) {
        // better-auth's message is the useful one (wrong password, email taken, password too
        // short). Showing a generic string here would hide the only thing that helps.
        setError(result.error.message ?? 'That did not work.')
        return
      }
      router.push(next)
      router.refresh()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto flex min-h-svh w-full max-w-sm flex-col justify-center px-6 py-12">
      <div className="mb-6">
        <h1 className="font-heading text-lg font-medium">
          {mode === 'sign-in' ? 'Sign in' : 'Create an account'}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your Sims are scoped to your account. Use the same account whose API key the mod is
          configured with, or you will be looking at an empty list while your Sims register under
          a different owner.
        </p>
      </div>

      <form onSubmit={submit} className="flex flex-col gap-4">
        {mode === 'sign-up' && (
          <div className="flex flex-col gap-2">
            <Label htmlFor="name">Name</Label>
            <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
          </div>
        )}

        <div className="flex flex-col gap-2">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            required
          />
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
            required
          />
          {mode === 'sign-up' && (
            <p className="text-xs text-muted-foreground">At least 8 characters.</p>
          )}
        </div>

        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <Button type="submit" disabled={!canSubmit}>
          {busy ? 'Working…' : mode === 'sign-in' ? 'Sign in' : 'Create account'}
        </Button>
      </form>

      <button
        type="button"
        className="mt-6 text-xs text-muted-foreground underline underline-offset-4"
        onClick={() => {
          setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in')
          setError(null)
        }}
      >
        {mode === 'sign-in' ? 'No account yet? Create one' : 'Already have an account? Sign in'}
      </button>
    </div>
  )
}

export default function Page(): React.JSX.Element {
  // `useSearchParams` needs a Suspense boundary or the whole route opts out of static rendering
  // and Next fails the build.
  return (
    <Suspense>
      <SignInForm />
    </Suspense>
  )
}
