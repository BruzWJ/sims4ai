/**
 * Delivering a freshly minted key to the machine running The Sims 4.
 *
 * Separate from the route on purpose. The route owns authentication; this owns the filesystem,
 * and the filesystem half is where every interesting failure lives — a wrong path, a mode that
 * silently stays 0644, a stale mod loading alongside the new one, a key minted but never
 * delivered. Importing a Next route handler into vitest does not settle, so logic that only the
 * route could reach was logic nothing could test.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'

import { gameHome, installName } from './game-home'
import { installPackagedMod, type ModResult } from './mod-package'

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
  /** Test seam for the independent packaged-mod copy; production always uses the fixed asset. */
  installMod?: () => ModResult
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

  const mod = deps.installMod === undefined ? installPackagedMod() : deps.installMod()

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
