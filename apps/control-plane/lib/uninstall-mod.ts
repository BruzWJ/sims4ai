/** Filesystem-only removal of the installed mod and its local API key. */
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { gameHome, modsDir } from './game-home'

export interface UninstallResult {
  /** Every file actually removed, absolute paths — so the UI can show what happened. */
  removed: string[]
}

/**
 * Remove the current script-mod artifact plus the local API-key file.
 * Missing or inaccessible files are omitted from the result, making repeated removal idempotent.
 */
export function uninstall(): UninstallResult {
  const removed: string[] = []
  const targets: string[] = []

  const mods = modsDir()
  if (mods !== null) {
    targets.push(join(mods, 'Sims4AI.ts4script'))
  }
  targets.push(gameHome().keyFile)

  for (const path of targets) {
    try {
      // Targets are player-machine paths, not deployment inputs. Without the annotation,
      // Turbopack treats the shared filename as an output-tracing pattern and ships the release
      // asset with this removal-only route.
      rmSync(/* turbopackIgnore: true */ path)
      removed.push(path)
    } catch {
      // Not there, or not removable. Nothing to report for this one.
    }
  }
  return { removed }
}
