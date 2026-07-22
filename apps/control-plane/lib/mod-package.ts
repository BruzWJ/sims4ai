/** Runtime access to the one release-packaged Sims4AI mod artifact. */
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { modsDir } from './game-home'

export interface ModResult {
  installed: boolean
  path?: string
  reason?: string
}

/**
 * Resolve the fixed build-packaged asset. Next includes this file explicitly for the key route;
 * request handling never walks source or invokes Python.
 */
export function packagedModArtifact(): string | null {
  const file = join(
    /*turbopackIgnore: true*/ process.cwd(),
    'server-assets',
    'Sims4AI.ts4script',
  )
  return existsSync(/* turbopackIgnore: true */ file) ? file : null
}

/**
 * Copy the fixed build-packaged mod asset into the Sims 4 Mods folder.
 *
 * BEST EFFORT — it never throws, because the mod and the key are independent. Rotating a key on a
 * machine whose Mods folder has moved, or a deployment missing its packaged asset, must still
 * rotate the key.
 */
export function installPackagedMod(
  artifact: string | null = packagedModArtifact(),
  mods: string | null = modsDir(),
): ModResult {
  if (mods === null) {
    return {
      installed: false,
      reason:
        'no Sims 4 Mods folder found. The game creates it on first launch; under Proton/Wine it ' +
        'lives inside the prefix — set SIMS4AI_MODS_DIR to point at it',
    }
  }
  if (artifact === null) {
    return {
      installed: false,
      reason: 'the server deployment does not contain its packaged Sims4AI.ts4script asset',
    }
  }
  try {
    const installed = join(mods, 'Sims4AI.ts4script')
    // The source is the explicit release asset in Next's route-scoped trace. Do not let the
    // request-time destination make Turbopack infer a filesystem dependency tree.
    copyFileSync(/* turbopackIgnore: true */ artifact, installed)
    return { installed: true, path: installed }
  } catch {
    return { installed: false, reason: 'could not write into the Mods folder' }
  }
}
