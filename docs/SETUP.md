# Sims4AI — Setup

This is the whole install, start to finish. You should not need any other document.

---

## What you are setting up

Two processes, on opposite sides of a boundary that matters a great deal:

| | Where it runs | What it is | How it talks |
|---|---|---|---|
| **Server + control plane** | Your machine (or WSL2) | A Next.js app in `apps/control-plane`, backed by PostgreSQL 18 in Docker | Listens on **port 8765** |
| **The mod** | *Inside The Sims 4* | `sims4_ai_mod/` — a Python **3.7**, stdlib-only script mod compiled to `Sims4AI.ts4script` | **Pushes** HTTP POSTs to the server (`/v1/events`, `/v1/chat`, `/v1/household`) on game events and on a 90-second heartbeat |

The mod is the only client. The server never calls into the game; every exchange is started by
the mod. You drive everything else from the web UI at `http://localhost:8765`.

> **The Sims 4 is a Windows/macOS process.** It reads *that* operating system's environment
> variables and *that* operating system's home directory — never WSL's. This single fact is the
> source of most setup failures. See [WSL2](#platform-b--wsl2-server--windows-game).

---

## Prerequisites

| Need | Why | Check |
|---|---|---|
| **Bun** | Runs every project script | `bun --version` |
| **Docker** (with Compose) | Local PostgreSQL 18 | `docker compose version` |
| **Python 3.7** | Compiles the mod's `.pyc` for the game's interpreter. Nothing else — you do not develop in it | `make python37` |
| **`uv`** | How `make build-mod` invokes Python | `uv --version` |
| **The Sims 4** | With **Script Mods enabled** (see below) | — |
| An **OpenRouter API key** | The model provider | — |

Python 3.7 is long EOL. It is gone from current Debian/Ubuntu repositories — `deadsnakes` stopped
carrying it after 20.04 — and `uv`'s prebuilt interpreters start at 3.8. So there is nothing to
install, and one command that builds it:

```bash
make python37     # compiles CPython 3.7.17 into ~/.local/python37; a few minutes, once
```

`make build-mod` then finds it automatically. If you already have a 3.7 somewhere — including a
Windows `python.exe` — point at it instead with `PYTHON37=/absolute/path/to/python`.

You only need it on the machine that *builds* the mod, not the one that runs the game. The game
ships its own 3.7 interpreter; what the build produces is bytecode that interpreter can load.

---

## The quick path

```bash
git clone <repo> sims4ai && cd sims4ai
bun install
cp .env.example .env
```

Edit `.env` and set one thing:

```dotenv
BETTER_AUTH_SECRET=   # generate with: openssl rand -base64 32
```

It is **required**. Every Sim, API key and provider credential is scoped to an account, so a
deployment without accounts has nothing to own anything; the server refuses to start without it.

```bash
bun run db:up        # PostgreSQL 18 in Docker; blocks until healthy
bun run db:migrate   # apply migrations
bun run db:provision:arena # create/harden the read-only research role
bun run dev          # http://localhost:8765
```

Open `http://localhost:8765`. You will be sent to **`/sign-in`** — sign-in and sign-up are the same
page, and the first account you create is yours. Then go to **`/settings`** and:

1. Paste your **OpenRouter key**. Stored per-user in the database, never in `.env`.
2. Press **Install key into the game**.

That second press copies the release-packaged mod into your Sims 4 Mods folder, issues the API key,
and writes it to the file the mod reads. It never walks source or invokes Python at request time.
**The key is never shown in the browser and you never touch a file** — it goes straight from the
mint to disk. The page reports the exact path it wrote to.

Then launch The Sims 4 and load a save. On zone load the mod POSTs the household roster to
`/v1/household` and every Sim appears in `/sims`. Pick a Sim, choose a model, press **Enable**.

> Install needs the server and the game on the SAME machine, because it writes to that machine's
> filesystem. That is true of every supported setup, WSL included — `/mnt/c` is the same filesystem
> Windows sees.

Keep `NEXT_PUBLIC_APP_URL=http://localhost:8765` in step with the actual port by hand; auth
callbacks are built from it and a mismatch breaks sign-in.

---

## Where the API key goes

**One file. `<SIMS4AI_HOME>/api_key`.** The mod sends it as the `X-API-Key` header.

You do not normally create or edit this file. **Install key into the game** writes it for you, and
the mod itself creates it (empty) the first time it loads, so the path is always correct by
construction — resolved by the same process, on the same OS, that will later read it.

`SIMS4AI_HOME` is `$SIMS4AI_HOME` if set, else `~/.sims4ai` — **as resolved by the operating system
running The Sims 4**, which on WSL setups is Windows, not Linux.

The server URL has one override, `SIMS4AI_SERVER_URL`, and one default, `http://127.0.0.1:8765`. Set
the override only for a non-default port or a hosted deployment.

---

## Platform A — Linux / macOS, all local

Server and game on the same machine, one home directory, no boundary to get wrong.

```bash
bun install
cp .env.example .env        # then edit per "Modes" above
bun run db:up
bun run db:migrate
bun run db:provision:arena
bun run dev
```

Key file:

```bash
mkdir -p ~/.sims4ai && printf 'PASTE_YOUR_KEY_HERE' > ~/.sims4ai/api_key
```

Press **Install key into the game** in `/settings` and both halves are done — the mod is built if
needed, copied into `~/Documents/Electronic Arts/The Sims 4/Mods`, and the key written.

`make install-mod` still works if you prefer it, and takes `MODS_DIR=` when your Mods folder is
somewhere unusual.

On Linux (Sims 4 under Proton/Wine) point `MODS_DIR` at the Mods folder inside your prefix, e.g.
`~/.steam/steam/steamapps/compatdata/<appid>/pfx/drive_c/users/steamuser/Documents/Electronic Arts/The Sims 4/Mods`.

`http://127.0.0.1:8765` is reachable from the game with no extra configuration.

---

## Platform B — WSL2 server + Windows game

The common setup, and the one with the real traps. Read the boundary table before typing anything.

### Which side does what

| | **WSL2 (Linux)** | **Windows** |
|---|---|---|
| Runs | Bun, Next.js, Docker, PostgreSQL | The Sims 4, and therefore the mod |
| Reads `.env` | **yes** — the server does | **no** — the mod cannot see it, ever |
| Reads `<SIMS4AI_HOME>/api_key` | irrelevant | **yes** — and resolves `SIMS4AI_HOME` with Windows' `~` |
| `~` means | `/home/<you>` | `C:\Users\<you>` |
| `SIMS4AI_HOME` defaults to | `/home/<you>/.sims4ai` — **the mod never looks here** | `C:\Users\<you>\.sims4ai` — **this is the one that counts** |

**Nothing you set in a WSL shell reaches the game.** Not `.bashrc`, not `.env`, not a systemd
unit — The Sims 4 was launched by Windows and sees only Windows' environment and Windows' home
directory. That is why the key goes in a *file* on the Windows side: it is the one channel both
sides can reach.

The bridge is the filesystem. These are the same directory:

```
C:\Users\<you>\.sims4ai          ← what the mod sees
/mnt/c/Users/<you>/.sims4ai      ← what WSL sees
```

**You do not have to do any of this by hand.** Press **Install key into the game** in `/settings`
and the server resolves the Windows side for you — it asks Windows for `%USERPROFILE%` via
`cmd.exe` rather than guessing, then writes the key there with mode 600. The page shows the exact
path so you can compare it against the one the mod logs at startup.

The manual equivalent, if you ever need it:

```bash
mkdir -p /mnt/c/Users/YOURNAME/.sims4ai
printf 'PASTE_YOUR_KEY_HERE' > /mnt/c/Users/YOURNAME/.sims4ai/api_key
```

Use `printf`, not `echo` — `echo` appends a newline you then have to reason about.

### Networking: nothing to do

WSL2 forwards `127.0.0.1:8765` from Windows into the WSL VM automatically, and 8765 is exactly the
mod's default. No configuration or address-discovery file is involved.

To confirm the forward, from a **Windows** PowerShell prompt with `bun run dev` running in WSL:

```powershell
curl.exe http://127.0.0.1:8765/v1/health
```

`/v1/health` is the only endpoint that needs no key, which makes it the right thing to test with.

### Building the mod under WSL

```bash
make build-mod
make install-mod
```

`make install-mod` walks `/mnt/c/Users/<you>/` and picks the first Mods folder it finds, in this
order:

1. `Documents\Electronic Arts\The Sims 4\Mods` — local, non-redirected. **The one you want.**
2. `OneDrive\Documents\Electronic Arts\The Sims 4\Mods` — last resort, [see below](#onedrive-breaks-script-mods)

Override with `make install-mod MODS_DIR="/mnt/c/Users/YOURNAME/Documents/Electronic Arts/The Sims 4/Mods"`.

> **The Python 3.7 trap.** `build.py` looks for `python3.7` on PATH first, then falls back to a
> **Windows** `python.exe` under `C:\Python37\` or
> `C:\Users\<u>\AppData\Local\Programs\Python\Python37\`. When it falls back, it compiles into a
> temp directory on the **WSL** filesystem (`/tmp/sims4ai-build-*`), which a Windows `python.exe`
> cannot see — and the build fails. **Install `python3.7` inside WSL** (deadsnakes, above). That is
> the reliable route. Override the interpreter explicitly with `PYTHON37=/path/to/python3.7` if you
> need to.

---

## Platform C — Native Windows

Everything on Windows: Bun, Docker Desktop, the game.

```powershell
bun install
copy .env.example .env      # then edit per "Modes" above
bun run db:up
bun run db:migrate
bun run db:provision:arena
bun run dev
```

Key file — `$HOME` in PowerShell is `C:\Users\<you>`, which is what the mod resolves too:

```powershell
New-Item -ItemType Directory -Force "$HOME\.sims4ai" | Out-Null
Set-Content -NoNewline -Path "$HOME\.sims4ai\api_key" -Value "PASTE_YOUR_KEY_HERE"
```

There is no environment-variable alternative for the key: the file is the only source, so there is
never a question of which one won.

Building the mod: the Makefile is written for a POSIX shell, so run `build.py` directly with a real
Python 3.7 and copy the artefact yourself.

```powershell
cd sims4_ai_mod
C:\Python37\python.exe build.py
copy Sims4AI.ts4script "$HOME\Documents\Electronic Arts\The Sims 4\Mods\"
```

(`bun run mod:build` invokes bare `python`, which resolves on Windows but not on Debian/Ubuntu/WSL,
where only `python3` exists. On Windows it works; elsewhere use `make build-mod`.)

---

## Enable Script Mods in the game

Nothing loads without this.

**Game Options → Other →** tick **Enable Custom Content and Mods** *and* **Script Mods Allowed**.
Then **restart the game** — script mods are only scanned at startup, and the toggle itself requires
a restart to take effect.

`Sims4AI.ts4script` goes **directly in `Mods\`**, or at most one subfolder deep. Sims 4 does not scan
script mods nested deeper than one level.

---

## OneDrive breaks script mods

Still the number-one failure mode, and it is silent.

If OneDrive backs up your `Documents` folder, every file inside becomes a **Files-On-Demand reparse
point** — a placeholder, not a real file. The Sims 4 script-mod loader cannot read reparse points
and skips your mod without an error. **Setting "Always keep on this device" does not fix it.** The
file is still a reparse point.

**The fix:** stop OneDrive from backing up `Documents`.

1. OneDrive tray icon → **Settings** → **Sync and backup** → **Manage backup**
2. Turn **off** the **Documents** toggle
3. OneDrive leaves the files under `C:\Users\<you>\OneDrive\Documents\`. Move
   `Electronic Arts\The Sims 4\` back to `C:\Users\<you>\Documents\`
4. Reinstall the mod into the new (local) path and restart the game

The Makefile's Mods-folder detection deliberately prefers local `Documents` over the OneDrive copy,
so once you have moved the folder, `make install-mod` picks the right one on its own.

---

## Verify it works

**Without the game** — `bun run test` deterministically covers the decision and resume loop with
injected providers. For a live HTTP acceptance, leave `bun run dev` running in one terminal and
explicitly opt into a real provider call in another:

```bash
SIMS4AI_SMOKE_REAL_PROVIDER=1 \
SIMS4AI_SMOKE_MODEL=openai/gpt-4.1-mini \
bun run smoke
```

The run spends real tokens. It targets `http://127.0.0.1:8765` by default; override that with
`SIMS4AI_SMOKE_BASE`, and use `SIMS4AI_SMOKE_PROVIDER` when the configured provider is not
OpenRouter. Passing verifies the server, database, installed-mod HTTP wire, and a measured provider
call. It does not execute the mod or validate EA hooks.

**In the game.** Open the cheat console with `Ctrl+Shift+C`. Exactly three commands exist:

| Command | What it does |
|---|---|
| `ai.help` | Lists the commands. If this prints anything at all, the mod loaded. |
| `ai.status` | Server + provider health and the current Sim's state, read-only |
| `ai.chat <message>` | Plants an intrusive thought. The AI may act on it or ignore it — it is a suggestion, not an order. |

There is no `ai.start`, `ai.stop`, or `ai.journal`. Starting and stopping is per-Sim, in `/sims`.


Then complete the recorded [target-build acceptance](IN_GAME_ACCEPTANCE.md). It uses two enabled
Sims and captures the exact game build, artifact hash, source commit, Sim/event/dispatch identities,
screenshots, logs, and SQL evidence. A single Sim eventually showing activity is useful diagnosis,
but it does not prove off-camera scoping, natural queue drain, or dynamic affordances.

---

## The Makefile

`make` covers the mod — the Python half. `bun run` covers the server. The two never overlap, so
there is no target whose name collides with a `bun run` script.

| Target | |
|---|---|
| `make help` | lists targets and shows the resolved `SIMS4AI_HOME` / `MODS_DIR` |
| `make python37` | builds CPython 3.7 into `~/.local/python37` — once, if the game's bytecode version is missing |
| `make build-mod` | packages `sims4_ai_mod/` into `Sims4AI.ts4script` |
| `make install-mod` | build + copy into the Mods folder |
| `make uninstall-mod` | remove it |
| `make test-ts4` | the mod's test suite (same as `bun run mod:test`) |
| `make lint` / `lint-fix` / `format` / `clean` | `sims4_ai_mod/` only |

---

## Command reference

Everything runs **from the repo root**.

| Command | |
|---|---|
| `bun install` | dependencies |
| `bun run setup` | `install` + `db:up` + `db:migrate` + Arena-role provisioning |
| `bun run db:up` / `db:stop` | start / stop PostgreSQL. `db:stop` is a pause: the container and your data both survive, and `db:up` brings it back |
| `bun run db:migrate` | apply migrations |
| `bun run db:provision:arena` | create/harden the read-only `research.*` role (requires PostgreSQL role-management privilege) |
| `bun run db:generate` | generate a migration from schema changes — **never hand-write one** |
| `bun run db:reset` | destroy the volume and rebuild from scratch |
| `bun run db:test:reset` | validate, recreate, migrate, and provision only the explicit `SIMS4AI_TEST_DATABASE_URL` target |
| `bun run db:studio` | Drizzle Studio |
| `bun run dev` | dev server on 8765 |
| `bun run build` / `bun run start` | production build / serve |
| `bun run test` / `bun run typecheck` | control-plane suite |
| `bun run smoke` | opt-in real-provider server acceptance; no game (server must be running) |
| `make build-mod` / `install-mod` / `uninstall-mod` | the mod |
| `make test-ts4` (= `bun run mod:test`) | mod tests |

Database, for reference: `postgresql://sims4ai:sims4ai@127.0.0.1:55433/sims4ai`, container `sims4ai-db`,
image `postgres:18-alpine`, host port **55433**.

Routes: `/` redirects to **`/sims`**. The other pages are **`/settings`** and **`/sign-in`**.

The model field in `/sims` is a searchable picker populated with the text-and-tool-capable models
OpenRouter makes available to your saved key. Open **Configure**, search by model name or slug, and
choose one explicitly — a new Sim remains inert until you do. The provider is not exposed and
defaults to `openrouter`.

The picker loads only when Configure opens. If OpenRouter is temporarily unavailable, the current
selection is preserved and you can retry without losing the rest of the form. A Sim configured for
a non-OpenRouter provider keeps the manual model field instead.

---

## Troubleshooting

**`cannot reach the Sims4AI server at http://127.0.0.1:8765`**
`bun run dev` is not running, or `SIMS4AI_SERVER_URL` is set to somewhere it is not. On WSL, check
the *Windows-side* environment — the mod cannot see WSL's.

**Nothing happens in game; `ai.help` prints nothing.**
The mod did not load. In order: Script Mods enabled and game restarted? `Sims4AI.ts4script` in `Mods\`
or one folder deep? Is `Mods\` under OneDrive?

**`bun run mod:build` fails with `python: command not found`.**
Debian/Ubuntu/WSL ship `python3`, not `python`. Use `make build-mod`.

**`bun run db:up` hangs.**
It waits on the healthcheck (`--wait`). Check Docker is running, and that nothing else holds host
port 55433.

**Sims never appear in `/sims`.**
The roster syncs on **zone load**. Load into a lot — the main menu does not trigger it.

**`make build-mod` says "Python 3.7 not found".**
The game's loader only accepts Python 3.7 bytecode, and current Linux distributions no longer
package 3.7 (`uv`'s builds start at 3.8). Run `make python37` once — it compiles CPython 3.7.17
into `~/.local/python37`, which the build script then finds on its own.

**`make install-mod` says the Mods folder was not found.**
The Sims 4 creates `Documents\Electronic Arts\The Sims 4\Mods` the first time it runs, not when
it installs. Launch the game once, or pass the path yourself:
`make install-mod MODS_DIR="/mnt/c/Users/YOU/Documents/Electronic Arts/The Sims 4/Mods"`.

---

## Environment variables

`.env.example` holds three runtime values and one required test-tooling value. Everything else has
a working default and is listed here, so the template stays a template instead of turning into a
manual.

**Required — `.env` at the repo root:**

| Variable | |
|---|---|
| `NEXT_PUBLIC_APP_URL` | Origin users reach this on. Auth callbacks are built from it, so a mismatch breaks sign-in. |
| `DATABASE_URL` | The one PostgreSQL instance. Change the port here and in `docker-compose.yml` together. |
| `BETTER_AUTH_SECRET` | Signs session cookies. `openssl rand -base64 32`. The server refuses to start without it. |

**Required by test tooling — `.env` at the repo root:**

| Variable | |
|---|---|
| `SIMS4AI_TEST_DATABASE_URL` | A distinct, explicitly test-named database. There is no fallback to `DATABASE_URL`; `bun run db:test:reset` refuses missing URLs, the production database name even through another host alias, maintenance databases, production-named targets, and non-test names before dropping anything. |

**Optional — server side:**

| Variable | Default | |
|---|---|---|
| `SIMS4AI_CODE_VERSION` | `dev` | Stamped on every run row, so a behaviour change traces to a code change. Worth setting in a deployment; noise locally. |

**Optional — tooling:**

| Variable | Default | |
|---|---|---|
| `SIMS4AI_STUDIO_PORT` | `4983` | Drizzle Studio's own port. |
| `SIMS4AI_SMOKE_BASE` | `http://127.0.0.1:8765` | Target for `bun run smoke`. |
| `SIMS4AI_API_KEY` | — | Key `bun run smoke` authenticates with. |
| `SIMS4AI_SMOKE_REAL_PROVIDER` | off | Must be `1` to acknowledge that smoke spends real tokens. |
| `SIMS4AI_SMOKE_MODEL` | — | Provider model slug used by the real-provider smoke run. |
| `SIMS4AI_SMOKE_PROVIDER` | `openrouter` | Provider used by the real-provider smoke run. |
| `SIMS4AI_MOD_ARTIFACT` | packaged release asset | Build-time path, relative to the repository root or absolute, to a prebuilt `Sims4AI.ts4script`; `bun run build` copies and validates it before Next traces the fixed server asset. |

**Read by the mod, NOT by the server — and never from `.env`:**

The mod runs inside The Sims 4 and reads the environment of whatever OS the game is on. Setting
either of these in `.env` does nothing; set them in that OS's environment, and only if you need to.

| Variable | Default | |
|---|---|---|
| `SIMS4AI_HOME` | `~/.sims4ai` | Where the mod keeps `api_key`. The default is correct whenever the game and the server share a machine — see [Where the API key goes](#where-the-api-key-goes). |
| `SIMS4AI_SERVER_URL` | `http://127.0.0.1:8765` | Only for a non-default port or a hosted deployment. |

Neither credential the deployment needs is here. Your OpenRouter key and the mod's API key are
both per-user and set in the control plane's **Settings** page.
