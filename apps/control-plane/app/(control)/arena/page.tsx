/** `/arena` — a live, read-only view of this account's experimental runs. */
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'

import { getSessionUser } from '../../../lib/better-auth'
import { listArenaRuns } from '../../../lib/arena'
import { db } from '../../../../../packages/db/index'

import { RunList } from './run-list'

export const metadata = { title: 'Arena · Sims4AI control plane' }

export default async function ArenaPage(): Promise<React.JSX.Element> {
  const request = new Request('http://control.local/arena', {
    headers: await headers(),
  })
  const userId = await getSessionUser(request)
  if (userId === null) redirect('/sign-in?next=/arena')

  const runs = await listArenaRuns(db, userId)

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-medium">Arena</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Live run totals for your Sims. This view reads the append-only
          research record through its restricted, read-only database role.
        </p>
      </div>
      <RunList runs={runs} />
    </div>
  )
}
