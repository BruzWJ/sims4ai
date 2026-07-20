/**
 * Where the server writes the mod's key.
 *
 * These matter more than their size suggests: this module decides the destination of a live
 * credential. Every failure mode here is silent — the write succeeds, the file exists, and the
 * mod simply never sees it. There is no error to notice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { gameHome, installName, modsCandidates } from '../game-home'

const ORIGINAL = process.env.SIMS4AI_HOME

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.SIMS4AI_HOME
  else process.env.SIMS4AI_HOME = ORIGINAL
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('gameHome', () => {
  it('lets an explicit SIMS4AI_HOME win, because the mod resolves it first too', () => {
    process.env.SIMS4AI_HOME = '/somewhere/custom'
    const home = gameHome()
    expect(home.dir).toBe('/somewhere/custom')
    expect(home.keyFile).toBe('/somewhere/custom/api_key')
  })

  it('ignores a blank SIMS4AI_HOME rather than writing to "/api_key"', () => {
    // An empty assignment in .env is `SIMS4AI_HOME=`, which is a set-but-empty variable. Treating
    // that as a path would resolve the key file to the filesystem root.
    process.env.SIMS4AI_HOME = '   '
    expect(gameHome().dir).not.toBe('')
    expect(gameHome().keyFile).not.toBe('/api_key')
  })

  it('always lands on api_key inside the directory it reports', () => {
    delete process.env.SIMS4AI_HOME
    const home = gameHome()
    expect(home.keyFile).toBe(`${home.dir}/api_key`)
    expect(home.dir.endsWith('.sims4ai')).toBe(true)
  })

  it('reports how it resolved, so a human can check it against the game log', () => {
    delete process.env.SIMS4AI_HOME
    expect(['wsl', 'local']).toContain(gameHome().origin)
  })
})

describe('installName', () => {
  it('is stable for one directory, so re-installing REPLACES rather than accretes', () => {
    expect(installName('/mnt/c/Users/a/.sims4ai')).toBe(installName('/mnt/c/Users/a/.sims4ai'))
  })

  it('differs per directory, so two installs on one host do not revoke each other', () => {
    // A Linux game and a Windows game under the same WSL box are genuinely separate installs.
    expect(installName('/home/a/.sims4ai')).not.toBe(installName('/mnt/c/Users/a/.sims4ai'))
  })

  it('fits better-auth\'s 32-char limit even for an absurd path', () => {
    // Not cosmetic: exceeding it is a 400 from the plugin and the whole install fails.
    const long = installName(`/mnt/c/Users/${'x'.repeat(500)}/.sims4ai`)
    expect(long.length).toBeLessThanOrEqual(32)
  })

  it('does not collide on a shared path prefix, which would revoke another machine\'s key', () => {
    expect(installName('/mnt/c/Users/aaaaaaaaaaaaaaaaaaaaaaaaaaaa/.sims4ai'))
      .not.toBe(installName('/mnt/c/Users/aaaaaaaaaaaaaaaaaaaaaaaaaaab/.sims4ai'))
  })
})

/**
 * Per-platform Mods resolution.
 *
 * These run the branches that are UNREACHABLE from the machine the developer is on. On a WSL box
 * the Linux/Proton branch never executes, so an end-to-end check there proves nothing about a
 * Linux user — which is exactly how a platform ships broken.
 */
describe('modsCandidates', () => {
  const noDirs = (): string[] => []

  it('macOS: the same-system Documents folder, and no Windows paths', () => {
    const out = modsCandidates(
      { platform: 'darwin', home: '/Users/ann', winHome: null, user: 'ann' },
      noDirs,
    )
    expect(out[0]).toBe('/Users/ann/Documents/Electronic Arts/The Sims 4/Mods')
    expect(out.some((p) => p.includes('/mnt/c'))).toBe(false)
    expect(out.some((p) => p.includes('compatdata'))).toBe(false)
  })

  it('native Windows: homedir is already C:\\Users\\<u>, so one candidate covers it', () => {
    const out = modsCandidates(
      { platform: 'win32', home: 'C:\\Users\\ann', winHome: null, user: 'ann' },
      noDirs,
    )
    expect(out[0]).toContain('C:\\Users\\ann')
    expect(out[0]).toContain('The Sims 4')
  })

  it('Linux: searches the Proton prefixes that exist, plus the default Wine prefix', () => {
    const out = modsCandidates(
      { platform: 'linux', home: '/home/ann', winHome: null, user: 'ann' },
      (d) => (d.includes('compatdata') ? ['1222670'] : []),
    )
    expect(out).toContain(
      '/home/ann/.steam/steam/steamapps/compatdata/1222670/pfx/drive_c/users/steamuser/Documents/Electronic Arts/The Sims 4/Mods',
    )
    expect(out).toContain(
      '/home/ann/.wine/drive_c/users/ann/Documents/Electronic Arts/The Sims 4/Mods',
    )
  })

  it('WSL: Windows paths, and OneDrive LAST because its placeholders break the loader', () => {
    const out = modsCandidates(
      { platform: 'linux', home: '/home/ann', winHome: '/mnt/c/Users/ann', user: 'ann' },
      noDirs,
    )
    const plain = out.indexOf('/mnt/c/Users/ann/Documents/Electronic Arts/The Sims 4/Mods')
    const oneDrive = out.indexOf(
      '/mnt/c/Users/ann/OneDrive/Documents/Electronic Arts/The Sims 4/Mods',
    )
    expect(plain).toBeGreaterThan(-1)
    expect(oneDrive).toBeGreaterThan(plain)
    // Under WSL the game is on Windows, so Proton paths are noise.
    expect(out.some((p) => p.includes('compatdata'))).toBe(false)
  })
})
