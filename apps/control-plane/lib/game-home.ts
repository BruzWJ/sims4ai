/**
 * Where The Sims 4 keeps its Sims4AI config — resolved from the SERVER, so the server can write
 * the mod's key there directly.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * The mod reads its key from `<SIMS4AI_HOME>/api_key`, resolved against the home directory of the
 * OS running the game. Handing that path to a human was the worst step in setup: under WSL the
 * server's `~` is `/home/<u>` and the game's is `C:\Users\<u>`, and a key written to the wrong one
 * produces no error at all — just a 401 an hour later. Resolving it here means the plaintext key
 * goes straight from the mint to the file and never appears in a browser.
 *
 * ─── THE ASSUMPTION, STATED PLAINLY ─────────────────────────────────────────
 * This assumes the server and the game are on the SAME MACHINE. That is true of every supported
 * setup — including WSL, where /mnt/c is the same filesystem Windows sees — and false the moment
 * this is hosted. Nothing enforces it, and nothing can: the server cannot see the game.
 *
 * If this project ever runs hosted, this whole mechanism is REPLACED, not supplemented with a
 * manual fallback. Two ways to deliver one credential is the dual path this codebase forbids.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'

/** True when this process is a Linux process inside WSL with the Windows drive mounted. */
function underWsl(): boolean {
  return process.platform === 'linux' && existsSync('/mnt/c/Users')
}

/**
 * The Windows profile directory as seen from WSL, e.g. `/mnt/c/Users/jun12`.
 *
 * Asks WINDOWS who it is, rather than guessing. The Makefile guesses — it takes the most recently
 * modified entry in /mnt/c/Users — and that directory also holds `Administrator`, `Public`,
 * `Temp` and service accounts, so the guess can silently pick a profile no human uses. For
 * copying a mod file that is a visible failure; for writing a secret it is the wrong file with no
 * symptom, so it is worth spawning a process to be sure.
 *
 * Returns null if anything is off — no cmd.exe, no `%USERPROFILE%`, no `wslpath`. Callers fall
 * back to the Linux home, which is correct for a non-WSL Linux install and merely useless under
 * WSL. Guessing would be worse than useless: it would write a live credential somewhere arbitrary.
 */
function windowsHomeFromWsl(): string | null {
  try {
    // cwd matters: run from a /mnt/c path or cmd.exe warns and can resolve UNC oddly.
    const raw = execFileSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], {
      cwd: '/mnt/c',
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()

    // Unexpanded means the variable is not set — cmd.exe echoes the literal rather than failing.
    if (raw === '' || raw === '%USERPROFILE%') return null

    const path = execFileSync('wslpath', ['-u', raw], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()

    if (path === '' || !existsSync(path)) return null
    return path
  } catch {
    return null
  }
}

/**
 * A stable name for THIS installation, used as the key's name.
 *
 * Deterministic on purpose: it is how a re-install finds and replaces the key it issued last time
 * instead of adding another. Keys would otherwise accrete one per press, all valid, with no way to
 * tell which machine holds which — and revoking the wrong one silently kills a working install.
 *
 * Host plus the resolved directory, because one host can legitimately have two: a Linux game and a
 * Windows one under the same WSL box resolve to different homes and are genuinely different
 * installs that must not overwrite each other's key.
 */
export function installName(dir: string): string {
  // 32 characters, hard: `@better-auth/api-key` defaults `maximumNameLength` to 32 and rejects a
  // longer name with a 400. The obvious `mod@<host>:<dir>` is ~43 for an ordinary WSL path, so
  // this failed on the very first press with "The name length is either too large or too small."
  //
  // The directory is HASHED rather than truncated. Truncating it would make
  // `/mnt/c/Users/a/.sims4ai` and `/mnt/c/Users/b/.sims4ai` collide on a shared prefix, and a
  // collision here means one machine's install silently revokes another's key.
  const tag = createHash('sha256').update(dir).digest('hex').slice(0, 6)
  return `mod@${hostname().slice(0, 21)}-${tag}`
}

export interface GameHome {
  /** Absolute path to the `.sims4ai` directory the mod reads. */
  dir: string
  /** Absolute path to the key file itself. */
  keyFile: string
  /** How it was resolved — shown in the UI so a human can sanity-check it against the game log. */
  origin: 'wsl' | 'local'
}

/**
 * Resolve `<SIMS4AI_HOME>` the way the mod will.
 *
 * Precedence matches `config.sims4ai_home()` in the mod, deliberately: an explicit SIMS4AI_HOME
 * wins, then the game OS's home. If the two disagree the key lands where the mod is not looking,
 * so this must not invent its own ordering.
 */
export function gameHome(): GameHome {
  const explicit = process.env.SIMS4AI_HOME
  if (explicit !== undefined && explicit.trim() !== '') {
    const dir = explicit.trim()
    return { dir, keyFile: join(dir, 'api_key'), origin: 'local' }
  }

  if (underWsl()) {
    const win = windowsHomeFromWsl()
    if (win !== null) {
      const dir = join(win, '.sims4ai')
      return { dir, keyFile: join(dir, 'api_key'), origin: 'wsl' }
    }
  }

  const dir = join(homedir(), '.sims4ai')
  return { dir, keyFile: join(dir, 'api_key'), origin: 'local' }
}


/* ─── The Mods folder ──────────────────────────────────────────────────────── */

/**
 * The repo root, found by walking up from this process's cwd looking for the mod source.
 *
 * Next runs with cwd = `apps/control-plane`, so nothing here can assume the repo root is cwd. A
 * hardcoded `../..` would be correct today and silently wrong the first time the app moves.
 */
export function repoRoot(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'sims4_ai_mod', 'ai_sim_mod'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** The built `.ts4script`, or null if `make build-mod` has not been run. */
export function modArtifact(): string | null {
  const root = repoRoot()
  if (root === null) return null
  const file = join(root, 'sims4_ai_mod', 'Sims4AI.ts4script')
  return existsSync(file) ? file : null
}

/**
 * True when mod source has changed since the artifact was built.
 *
 * The server CANNOT build the mod — that needs Python 3.7, which is the whole reason
 * `make python37` exists. So Install copies whatever `make build-mod` last produced. Without this
 * check, editing the mod and pressing Install reports success while silently shipping the previous
 * build, and the symptom is a fix that "did not work" for reasons nothing explains.
 *
 * Conservative: unreadable timestamps mean NOT stale, so this can only ever add a warning, never
 * block an install that would have worked.
 */
export function modArtifactIsStale(): boolean {
  const root = repoRoot()
  const artifact = modArtifact()
  if (root === null || artifact === null) return false
  try {
    const builtAt = statSync(artifact).mtimeMs
    const src = join(root, 'sims4_ai_mod', 'ai_sim_mod')
    return readdirSync(src)
      .filter((f) => f.endsWith('.py'))
      .some((f) => statSync(join(src, f)).mtimeMs > builtAt)
  } catch {
    return false
  }
}

export interface ModsProbe {
  platform: NodeJS.Platform
  /** Home of the OS running the SERVER. */
  home: string
  /** Windows home as seen from WSL, or null when not under WSL. */
  winHome: string | null
  /** `$USER`, used only for the default Wine prefix path. */
  user: string
}

const TAIL = join('Documents', 'Electronic Arts', 'The Sims 4', 'Mods')

/**
 * Every place The Sims 4 might keep its Mods folder, best first — a PURE function of the probe.
 *
 * Pure on purpose. The branches here are per-platform, and a developer can only ever be on one of
 * them: on this WSL box the Linux/Proton branch is unreachable, so an integration test "passing"
 * on Linux would prove nothing. Taking the platform as an argument is what makes macOS, native
 * Windows, Linux/Proton and WSL all checkable from one machine.
 *
 * Order matches the Makefile deliberately — two different answers to one question is how a mod
 * gets installed somewhere the game does not read. OneDrive is last: its Files-On-Demand
 * placeholders break the script-mod loader.
 */
export function modsCandidates(probe: ModsProbe, listDir: (d: string) => string[]): string[] {
  // macOS and native Windows both land here: node's homedir() is `C:\\Users\\<u>` on Windows.
  const out = [join(probe.home, TAIL)]

  // Linux has no native Sims 4 — it runs under Proton/Wine, and the Mods folder is inside the
  // prefix's fake C: drive. Which prefix depends on the Steam library and the app id, so the
  // standard layout is SEARCHED rather than guessed; anything else (Lutris, Heroic, Bottles, a
  // moved library) is what SIMS4AI_MODS_DIR is for.
  if (probe.platform === 'linux' && probe.winHome === null) {
    for (const lib of [
      join(probe.home, '.steam', 'steam', 'steamapps', 'compatdata'),
      join(probe.home, '.local', 'share', 'Steam', 'steamapps', 'compatdata'),
    ]) {
      for (const appId of listDir(lib)) {
        out.push(join(lib, appId, 'pfx', 'drive_c', 'users', 'steamuser', TAIL))
      }
    }
    out.push(join(probe.home, '.wine', 'drive_c', 'users', probe.user, TAIL))
  }

  if (probe.winHome !== null) {
    out.push(
      join(probe.winHome, TAIL),
      join(probe.winHome, 'Sims4Local', 'Mods'),
      join(probe.winHome, 'OneDrive', TAIL),
    )
  }

  return out
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Where The Sims 4 loads script mods from, or null if none of the candidates exist. */
export function modsDir(): string | null {
  const override = process.env.SIMS4AI_MODS_DIR
  if (override !== undefined && override.trim() !== '') {
    const dir = override.trim()
    return existsSync(dir) ? dir : null
  }

  const candidates = modsCandidates(
    {
      platform: process.platform,
      home: homedir(),
      winHome: underWsl() ? windowsHomeFromWsl() : null,
      user: process.env.USER ?? '',
    },
    safeList,
  )

  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir
    } catch {
      // Not there, or not readable. Next candidate.
    }
  }
  return null
}
