/**
 * The browser half of better-auth.
 *
 * `lib/better-auth.ts` configures the SERVER; nothing could reach it. There was no client, no
 * sign-in page and no way to create an account, so a deployment with `BETTER_AUTH_SECRET` set
 * rendered "Sign in to manage your Sims" above nothing to sign in with — and since Sims are
 * scoped to a user, that made the whole control plane unreachable.
 *
 * `baseURL` is deliberately omitted: better-auth then targets the origin the page was served
 * from, which is correct in dev, behind a tunnel, and in production without a build-time value to
 * keep in step. `NEXT_PUBLIC_APP_URL` is inlined at build time, so hardcoding it here would bake
 * one origin into the bundle and break every other.
 */
'use client'

import { createAuthClient } from 'better-auth/react'

export const authClient = createAuthClient()

export const { signIn, signUp, signOut, useSession } = authClient
