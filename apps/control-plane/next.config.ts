import { join } from 'node:path'

import type { NextConfig } from 'next'

// Next reads `.env` relative to THIS directory, not the workspace root — so the repo-root `.env`
// every other command uses was invisible here, and `bun run dev` from a clean shell died on the
// first render with "DATABASE_URL is not set". Loading it in the config runs before any
// route module is evaluated, which is what `packages/db/client.ts` needs.
import { loadRootEnv } from '../../load-env.mjs'

loadRootEnv()

const nextConfig: NextConfig = {
  // Next infers the workspace root from the nearest lockfile and was picking one OUTSIDE this
  // repo, which it warned about on every start.
  //
  // This MUST be the repo root, not `__dirname`. Turbopack will not resolve a module outside its
  // root, and every server module here imports `../../../packages/db/index` — so setting this to
  // the app directory turned a cosmetic startup warning into "Module not found: Can't resolve
  // '../../../packages/db/index'" on every page that touches the database. Typecheck and the test
  // suite both stayed green throughout, because neither goes through Turbopack's resolver.
  turbopack: { root: join(__dirname, '..', '..') },

  async rewrites() {
    return [
      // The in-game mod calls `/v1/...` with no `/api` prefix, and that CANNOT be changed on our
      // schedule — it ships as a compiled .ts4script inside the player's Sims 4 install, so a
      // path change means every user must rebuild and reinstall the mod.
      //
      // The wire protocol is therefore fixed and the server adapts to it. Routes stay under
      // `app/api/v1/*` by convention; these rewrites make them reachable at the path the mod
      // actually uses.
      { source: '/v1/:path*', destination: '/api/v1/:path*' },
    ]
  },
}

export default nextConfig
