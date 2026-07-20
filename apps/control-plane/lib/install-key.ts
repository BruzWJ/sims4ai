/**
 * Delivering a freshly minted key to the machine running The Sims 4.
 *
 * Separate from the route on purpose. The route owns authentication; this owns the filesystem,
 * and the filesystem half is where every interesting failure lives — a wrong path, a mode that
 * silently stays 0644, a stale mod loading alongside the new one, a key minted but never
 * delivered. Importing a Next route handler into vitest does not settle, so logic that only the
 * route could reach was logic nothing could test.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  gameHome, installName, modArtifact, modArtifactIsStale, modsDir, repoRoot,
} from './game-home'

export interface MintedKey {
  key: string
  id: string
}

export interface InstallDeps {
  /** Mint a key named `name`, returning its plaintext exactly once. */
  mint: (name: string) => Promise<MintedKey>
  /** Every key this account holds — used to retire the previous key for THIS machine. */
  list: () => Promise<{ id: string; name: string }[]>
  revoke: (keyId: string) => Promise<void>
}

export interface ModResult {
  installed: boolean
  path?: string
  reason?: string
}

export interface InstallResult {
  id: string
  name: string
  /** Where the key was written. Never the key itself. */
  path: string
  origin: 'wsl' | 'local'
  mod: ModResult
}

export class InstallFailed extends Error {
  constructor(readonly path: string, readonly cause: unknown) {
    super(`could not write ${path}`)
    this.name = 'InstallFailed'
  }
}

/**
 * Build the `.ts4script`, the same way `make build-mod` does.
 *
 * The server cannot compile Python 3.7 bytecode itself — but it does not have to. `build.py` runs
 * under ANY Python and subprocesses a 3.7 interpreter per module, locating one via `$PYTHON37`,
 * `python3.7` on PATH, or `~/.local/python37` (what `make python37` produces). So all this needs
 * is a `python3` to launch it with.
 *
 * Building HERE rather than telling the user to go and run make is the difference between one
 * button and a two-step ritual — and the ritual is the step people forget, which is how a "fix
 * that did not work" turns out to be an install of last week's code.
 *
 * Returns null on success, or a human-readable reason. Never throws: a failed build must not stop
 * the key from being installed.
 */
function buildMod(): string | null {
  const root = repoRoot()
  if (root === null) return 'could not locate the repository to build from'
  const cwd = join(root, 'sims4_ai_mod')

  for (const python of ['python3', 'python']) {
    try {
      execFileSync(python, ['build.py'], {
        cwd,
        encoding: 'utf8',
        // A cold build compiles 14 modules, each in its own subprocess. Generous, but bounded:
        // a hung build must not hold the request open forever.
        timeout: 180_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return null
    } catch (e) {
      const err = e as { code?: string; stderr?: string; stdout?: string }
      // Try the next interpreter name only if THIS one does not exist. Anything else is a real
      // build failure and must be reported rather than retried under a different name.
      if (err.code === 'ENOENT') continue
      // build.py's own message names the fix — usually `make python37`. Pass it through rather
      // than replacing it with something vaguer.
      const detail = (err.stderr || err.stdout || String(e)).trim().split('\n').slice(-3).join(' ')
      return `build failed: ${detail.slice(0, 300)}`
    }
  }
  return 'no python3 on PATH to run the mod build'
}

/**
 * Copy the built mod into the Sims 4 Mods folder.
 *
 * BEST EFFORT — it never throws, because the mod and the key are independent. Rotating a key on a
 * machine whose Mods folder has moved must still rotate the key, and a first install with nothing
 * built yet must still get its credential.
 */
function installMod(): ModResult {
  const mods = modsDir()
  if (mods === null) {
    return {
      installed: false,
      reason:
        'no Sims 4 Mods folder found. The game creates it on first launch; under Proton/Wine it ' +
        'lives inside the prefix — set SIMS4AI_MODS_DIR to point at it',
    }
  }
  // Build when there is nothing, or when what there is predates the source. Otherwise skip it:
  // a rebuild costs seconds and the overwhelmingly common press is "give me a key", not "I just
  // edited the mod".
  let buildNote: string | null = null
  if (modArtifact() === null || modArtifactIsStale()) {
    buildNote = buildMod()
  }

  const artifact = modArtifact()
  if (artifact === null) {
    return {
      installed: false,
      reason: buildNote ?? 'no built mod found, and the build produced nothing',
    }
  }
  try {
    // The mod was called SimAI before the rename. Both load if both are present, so every hook
    // attaches twice and each in-game event fires twice.
    rmSync(join(mods, 'SimAI.ts4script'), { force: true })
    copyFileSync(artifact, join(mods, 'Sims4AI.ts4script'))
    const installed: ModResult = { installed: true, path: join(mods, 'Sims4AI.ts4script') }
    // A build was attempted and failed, yet an older artifact existed and was copied. The install
    // is real but it is NOT the current code, and saying nothing here is how "I pressed Install"
    // and "the fix is live" quietly stop meaning the same thing.
    if (buildNote !== null) {
      installed.reason = `installed an EARLIER build — ${buildNote}`
    } else if (modArtifactIsStale()) {
      installed.reason = 'mod source is newer than this build — run `make build-mod` and install again'
    }
    return installed
  } catch {
    return { installed: false, reason: 'could not write into the Mods folder' }
  }
}

/**
 * Mint a key, write it where the mod reads it, and install the mod alongside.
 *
 * Throws {@link InstallFailed} if the key could not be delivered — the caller must revoke, because
 * a minted-but-undelivered key is a live credential nothing holds.
 */
export async function installKey(deps: InstallDeps): Promise<InstallResult> {
  const home = gameHome()
  const name = installName(home.dir)

  const created = await deps.mint(name)

  try {
    mkdirSync(home.dir, { recursive: true })
    // No trailing newline: the file's bytes ARE the secret.
    writeFileSync(home.keyFile, created.key, { encoding: 'utf8', mode: 0o600 })
    // Required, not defensive. `mode` on writeFileSync applies at CREATION only, and the mod's
    // `ensure_home()` has usually already created this file empty at game load — so on the normal
    // path the mode above is ignored and the file keeps its 0644.
    chmodSync(home.keyFile, 0o600)
  } catch (e) {
    // The key exists but was never delivered. Revoke it rather than leave a live credential that
    // nothing holds: otherwise the account accretes a valid key every time a disk write fails,
    // with no way to tell which are real.
    try {
      await deps.revoke(created.id)
    } catch {
      // Nothing better to do — the throw below still surfaces the failure to the caller.
    }
    throw new InstallFailed(home.keyFile, e)
  }

  const mod = installMod()

  // AFTER the write, never before: if this ran first and the write then failed, the machine would
  // be left with no working key at all. Failing here is survivable — the new key works and the
  // stale one is visible in the list to revoke by hand.
  try {
    for (const k of await deps.list()) {
      if (k.name === name && k.id !== created.id) await deps.revoke(k.id)
    }
  } catch {
    // Intentionally swallowed: a stale extra key is a tidiness problem, not a broken install.
  }

  return { id: created.id, name, path: home.keyFile, origin: home.origin, mod }
}

/* ─── uninstall ────────────────────────────────────────────────────────────── */

export interface UninstallResult {
  /** Every file actually removed, absolute paths — so the UI can show what happened. */
  removed: string[]
}

/**
 * Remove the mod script and the API-key file from this machine.
 *
 * The FILESYSTEM ONLY — the inverse of what installKey wrote to disk. It does NOT revoke the key,
 * touch the database, or delete the account: a key still works until it is revoked, and the Sims
 * are still there. This is "take the mod off this computer", nothing more.
 *
 * Removes BOTH mod artifacts (the current `Sims4AI.ts4script` and any pre-rename `SimAI.ts4script`)
 * so nothing is left for the game to load. Missing files are not an error — uninstalling twice, or
 * uninstalling something that was never installed, both succeed with a shorter list.
 */
export function uninstall(): UninstallResult {
  const removed: string[] = []
  const targets: string[] = []

  const mods = modsDir()
  if (mods !== null) {
    targets.push(join(mods, 'Sims4AI.ts4script'), join(mods, 'SimAI.ts4script'))
  }
  targets.push(gameHome().keyFile)

  for (const path of targets) {
    try {
      // `rmSync` with force:false throws ENOENT for a missing file, which is how we learn whether
      // it was actually there. Anything else (a permissions error) also throws and is skipped — an
      // uninstall must not fail loudly over one file it could not remove.
      rmSync(path)
      removed.push(path)
    } catch {
      // Not there, or not removable. Nothing to report for this one.
    }
  }
  return { removed }
}
