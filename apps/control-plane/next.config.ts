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

  // The install-key route copies this one release asset. Keep the include route-scoped: applying
  // it globally would ship the mod beside every API/page function.
  outputFileTracingIncludes: {
    '/api/control/keys': ['./server-assets/Sims4AI.ts4script'],
  },
  // The uninstall route mentions the same destination filename, which Turbopack conservatively
  // recognizes as the packaged source asset. It removes files only; keep that asset key-route-only.
  outputFileTracingExcludes: {
    '/api/control/mod': ['./server-assets/Sims4AI.ts4script'],
  },

  async rewrites() {
    return [
      // The one current mod/server contract uses `/v1/...`. Routes stay under `app/api/v1/*` by
      // Next convention, so this is a same-version path projection—not a protocol adapter. A wire
      // change updates both processes and ships with a rebuilt mod.
      { source: '/v1/:path*', destination: '/api/v1/:path*' },
    ]
  },
}

export default nextConfig
