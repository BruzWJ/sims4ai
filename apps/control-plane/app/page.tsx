/**
 * `/` — a signpost to the control plane, and nothing else.
 *
 * This was the `shadcn init` scaffold ("Project ready! You may now add components") and it
 * survived the entire build, so `bun run dev` opened on a template page while the real control
 * plane sat unlinked at `/sims`. Nothing pointed at it, and nothing said so.
 *
 * A redirect rather than a second copy of the Sims screen: one route renders the list. Two routes
 * rendering the same thing is how they drift.
 */
import { redirect } from 'next/navigation'

export default function Page(): never {
  redirect('/sims')
}
