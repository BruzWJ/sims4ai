/**
 * Delivering the key to the machine running the game.
 *
 * Every failure here is silent in production: the write succeeds, the file exists, and the mod
 * simply never authenticates — or worse, a live credential exists that nothing holds. So these
 * run against real tmpdirs and assert the filesystem, not the call graph.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installKey, InstallFailed } from '../install-key'

const KEY = 'sims4ai_abcdef0123456789'

let home: string
let mods: string
let mint: ReturnType<typeof vi.fn>
let list: ReturnType<typeof vi.fn>
let revoke: ReturnType<typeof vi.fn>

const deps = () => ({
  mint: mint as unknown as (name: string) => Promise<{ key: string; id: string }>,
  list: list as unknown as () => Promise<{ id: string; name: string }[]>,
  revoke: revoke as unknown as (id: string) => Promise<void>,
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sims4ai-home-'))
  mods = mkdtempSync(join(tmpdir(), 'sims4ai-mods-'))
  process.env.SIMS4AI_HOME = home
  process.env.SIMS4AI_MODS_DIR = mods
  mint = vi.fn(async () => ({ key: KEY, id: 'key-1' }))
  list = vi.fn(async () => [])
  revoke = vi.fn(async () => undefined)
})

afterEach(() => {
  delete process.env.SIMS4AI_HOME
  delete process.env.SIMS4AI_MODS_DIR
})

describe('installKey', () => {
  it('writes the key with no trailing newline, mode 600, and never returns it', async () => {
    const r = await installKey(deps())
    expect(readFileSync(join(home, 'api_key'), 'utf8')).toBe(KEY)
    expect(statSync(join(home, 'api_key')).mode & 0o777).toBe(0o600)
    // The point of writing it server-side: the secret must not travel back to a browser.
    expect(JSON.stringify(r)).not.toContain(KEY)
    expect(r.path).toBe(join(home, 'api_key'))
  })

  it('tightens the mode of a file the MOD already created', async () => {
    // The normal path: ensure_home() creates api_key empty at game load, so the file exists at
    // 0644 first — and writeFileSync's `mode` is honoured only on creation. Without the explicit
    // chmod the key sits world-readable and every other test here still passes.
    const file = join(home, 'api_key')
    writeFileSync(file, '')
    chmodSync(file, 0o644)
    await installKey(deps())
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('revokes the key it could not deliver', async () => {
    // A FILE where the directory must go: guaranteed ENOTDIR from mkdirSync, with no reliance on
    // /proc semantics (which differ under WSL).
    const blocker = join(tmpdir(), `sims4ai-blocker-${process.pid}`)
    writeFileSync(blocker, 'not a directory')
    process.env.SIMS4AI_HOME = join(blocker, 'nested')
    await expect(installKey(deps())).rejects.toBeInstanceOf(InstallFailed)
    // Otherwise a failed disk write leaves a live credential nothing holds.
    expect(revoke).toHaveBeenCalledWith('key-1')
  })

  it('retires the previous key for THIS machine and leaves other machines alone', async () => {
    let issued = ''
    mint = vi.fn(async (name: string) => { issued = name; return { key: KEY, id: 'new' } })
    list = vi.fn(async () => [
      { id: 'old-same-machine', name: issued },
      { id: 'other-machine', name: 'mod@elsewhere-abcdef' },
    ])
    await installKey(deps())
    const revoked = revoke.mock.calls.map((c) => c[0] as string)
    expect(revoked).toContain('old-same-machine')
    expect(revoked).not.toContain('other-machine')
  })

  it('reports the mod as not installed when there is no Mods folder, but still installs the key', async () => {
    process.env.SIMS4AI_MODS_DIR = join(tmpdir(), 'sims4ai-absent-mods')
    const r = await installKey(deps())
    expect(r.mod.installed).toBe(false)
    // Independent halves: a moved Mods folder must not block rotating a credential.
    expect(readFileSync(join(home, 'api_key'), 'utf8')).toBe(KEY)
  })

  it('removes a pre-rename SimAI.ts4script so the game does not load both', async () => {
    writeFileSync(join(mods, 'SimAI.ts4script'), 'old')
    const r = await installKey(deps())
    if (r.mod.installed) {
      // Both present means every hook attaches twice and each in-game event fires twice.
      expect(existsSync(join(mods, 'SimAI.ts4script'))).toBe(false)
      expect(existsSync(join(mods, 'Sims4AI.ts4script'))).toBe(true)
    } else {
      // The artifact is only present after `make build-mod`; skip rather than assert a stale build.
      expect(r.mod.reason).toContain('make build-mod')
    }
  })

  it('REBUILDS a stale artifact rather than shipping it', async () => {
    // Install used to copy whatever `make build-mod` last produced, so editing the mod and pressing
    // Install reported success while shipping the previous build. Now a stale artifact is rebuilt.
    const { modArtifact } = await import('../game-home')
    const artifact = modArtifact()
    if (artifact === null) return // no toolchain in this environment

    const { utimesSync, statSync: stat } = await import('node:fs')
    const original = stat(artifact).mtimeMs
    utimesSync(artifact, new Date(0), new Date(0)) // older than every source file

    const r = await installKey(deps())
    expect(r.mod.installed).toBe(true)
    expect(stat(artifact).mtimeMs).toBeGreaterThan(0) // rebuilt, not left at epoch
    expect(r.mod.reason).toBeUndefined()
    expect(original).toBeGreaterThan(0)
  }, 200_000)

  it('installs an EARLIER build loudly when the build fails, rather than silently', async () => {
    // The dangerous case: an old artifact exists, the rebuild fails, and the copy succeeds. The
    // install is real but it is NOT the current code, and silence here is how "I pressed Install"
    // and "the fix is live" stop meaning the same thing.
    const { modArtifact } = await import('../game-home')
    const artifact = modArtifact()
    if (artifact === null) return

    const { utimesSync } = await import('node:fs')
    const py = process.env.PYTHON37
    const path = process.env.PATH
    try {
      utimesSync(artifact, new Date(0), new Date(0)) // force a build attempt
      process.env.PYTHON37 = '/nonexistent/python3.7'
      process.env.PATH = '/nonexistent-bin'          // hide every interpreter
      const r = await installKey(deps())
      expect(r.mod.installed).toBe(true)
      expect(r.mod.reason).toContain('EARLIER build')
    } finally {
      if (py === undefined) delete process.env.PYTHON37
      else process.env.PYTHON37 = py
      process.env.PATH = path ?? ''
    }
  }, 200_000)

  it('builds the mod when none exists, rather than telling the user to go and run make', async () => {
    // `build.py` runs under any Python and subprocesses a 3.7 interpreter itself, so the server can
    // do this — and the step people forget is exactly how a "fix that did not work" turns out to be
    // an install of last week's code.
    const { modArtifact } = await import('../game-home')
    const artifact = modArtifact()
    if (artifact === null) return // no toolchain in this environment

    const { renameSync } = await import('node:fs')
    const stashed = `${artifact}.stashed`
    renameSync(artifact, stashed)
    try {
      const r = await installKey(deps())
      expect(r.mod.installed).toBe(true)
      expect(r.mod.reason).toBeUndefined() // a clean build carries no warning
      expect(existsSync(artifact)).toBe(true)
    } finally {
      if (existsSync(stashed)) renameSync(stashed, artifact)
    }
  }, 200_000)

  it('survives a listing failure — a stale key is untidy, not a broken install', async () => {
    list = vi.fn(async () => { throw new Error('db down') })
    const r = await installKey(deps())
    expect(r.path).toBe(join(home, 'api_key'))
  })
})

describe('uninstall — filesystem only', () => {
  it('removes the mod script and the key file, and reports what it removed', async () => {
    const { uninstall } = await import('../install-key')
    // Plant both artifacts and the key file where the resolvers point.
    writeFileSync(join(mods, 'Sims4AI.ts4script'), 'mod')
    writeFileSync(join(home, 'api_key'), 'sims4ai_key')

    const r = uninstall()
    expect(existsSync(join(mods, 'Sims4AI.ts4script'))).toBe(false)
    expect(existsSync(join(home, 'api_key'))).toBe(false)
    expect(r.removed).toContain(join(mods, 'Sims4AI.ts4script'))
    expect(r.removed).toContain(join(home, 'api_key'))
  })

  it('also removes a pre-rename SimAI.ts4script so nothing is left to load', async () => {
    const { uninstall } = await import('../install-key')
    writeFileSync(join(mods, 'SimAI.ts4script'), 'old')
    expect(uninstall().removed).toContain(join(mods, 'SimAI.ts4script'))
  })

  it('is idempotent — uninstalling when nothing is installed succeeds with an empty list', async () => {
    const { uninstall } = await import('../install-key')
    expect(uninstall().removed).toEqual([])
    // And a second call after a real uninstall is also empty, never an error.
    writeFileSync(join(home, 'api_key'), 'k')
    uninstall()
    expect(uninstall().removed).toEqual([])
  })
})
