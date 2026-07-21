# Sims4AI — Troubleshooting

Specific failure modes and the fixes that work for them, ordered by how often we hit each one.

There are two processes and the mod is the only client — it pushes, the server never calls into the
game. So the first question is always *which side*. Answer it without the game:

```bash
bun run dev     # in one terminal
bun run smoke   # in another
```

`bun run smoke` drives the server's whole HTTP loop end to end. Green means the server, the
database and your provider key are all fine, and whatever is wrong is on the mod side. Then find
your symptom below.

---

## `make build-mod` fails: "Python 3.7 not found"

**Symptom:**

```
Python 3.7 not found. Sims 4 uses Python 3.7 bytecode and the build script
needs that exact version to produce loadable .pyc files.
```

**Cause:** the `.ts4script` must contain Python **3.7** bytecode — the game ships its own 3.7
interpreter and the magic number is locked to it. Python 3.7 is EOL: distro packages for it are
gone from current Debian/Ubuntu, and `uv`'s python-build-standalone catalogue starts at 3.8. On a
modern WSL box there is nothing to install.

**Fix:** build it once, from source.

```bash
make python37     # CPython 3.7.17 into ~/.local/python37 — a few minutes, once
make build-mod
```

`build.py` looks for `python3.7` on PATH, then `~/.local/python37/bin/python3.7`, then a Windows
`python.exe` under `C:\Python37\` or `…\AppData\Local\Programs\Python\Python37\`. After
`make python37` it finds the second one on its own, and `make python37` is a no-op if the
interpreter is already built.

If you have 3.7 somewhere else, point at it explicitly:

```bash
PYTHON37=/path/to/python3.7 make build-mod
```

> The Windows fallback is a trap under WSL: `build.py` compiles into a temp directory on the *WSL*
> filesystem (`/tmp/simai-build-*`), which a Windows `python.exe` cannot see. Use a Linux-side 3.7.

---

## `make install-mod` fails: "Sims 4 Mods folder not found"

**Symptom:** the build succeeds, then:

```
Sims 4 Mods folder not found. The artifact is built and waiting at:
  sims4_ai_mod/Sims4AI.ts4script
```

**Cause:** almost always that the folder genuinely does not exist yet. **The Sims 4 creates
`Documents\Electronic Arts\The Sims 4\Mods` the first time the game runs**, not when you install
it. A machine where the game has never been launched has no Mods folder to copy into.

**Fix:** launch The Sims 4 once, quit, and re-run `make install-mod`.

If the folder exists somewhere the auto-detect doesn't walk — a non-default user profile, a second
drive, or a machine other than the one you build on — name it:

```bash
make install-mod MODS_DIR="/mnt/c/Users/YOURNAME/Documents/Electronic Arts/The Sims 4/Mods"
```

`make help` prints the `MODS_DIR` it resolved, which is the quickest way to see what it picked. The
lookup order is local `Documents` → `Sims4Local\Mods` → `OneDrive\Documents` — local wins
deliberately, see [OneDrive](#2-the-mods-folder-is-onedrive-redirected).

---

## Everything happens twice

**Symptom:** each in-game event produces two events, two decisions, two of everything in the
record — and burns twice the budget.

**Cause:** two copies of the mod are loaded. It was called `SimAI.ts4script` before the rename to
`Sims4AI.ts4script`; Sims 4 loads *every* `.ts4script` it finds, so if both are in the Mods folder
both attach their hooks.

**Fix:** `make install-mod` deletes the superseded file automatically and says so:

```
Removed superseded SimAI.ts4script (pre-rename build)
```

If you copied the mod in by hand, delete `SimAI.ts4script` from the Mods folder yourself and
restart the game. Any other stale copy — a backup, a second subfolder — has the same effect.

---

## Cheat commands do nothing — `ai.help` produces no output

**Symptom:** Cheat console accepts the command (no "command not found" error), but no text appears.
Game doesn't crash. No `lastException.txt`.

**Cause:** Sims 4's script-mod loader silently skipped your `.ts4script` file. Most common reasons:

### 1. The mod ships `.py` source instead of `.pyc`

Sims 4 patch 1.108 (June 2024) removed the auto-compile path. The loader now only accepts
pre-compiled bytecode. The `.ts4script` zip must contain `.pyc` files compiled against **Python
3.7** specifically (the bytecode magic is locked to that version).

**Fix:**
- `make python37` if you don't have a 3.7 interpreter (see above).
- `make install-mod` — `build.py` invokes Python 3.7 to produce loadable `.pyc` files.
- Restart The Sims 4 fully.

**Verify:** Unpack your `.ts4script` and check the magic of the first `.pyc`:
```bash
unzip -p Sims4AI.ts4script ai_sim_mod/main.pyc | head -c 4 | xxd
# Expected: 42 0d 0d 0a   (Python 3.7)
```
If you see anything else (`55 0d 0d 0a` = 3.8, `61 0d 0d 0a` = 3.9, `cb 0d 0d 0a` = 3.12), the
bytecode is the wrong version.

### 2. The Mods folder is OneDrive-redirected

Modern Windows defaults to OneDrive-backing the Documents folder. OneDrive wraps every file under
`Documents\` (and the folders themselves) in NTFS reparse-point placeholders, even when "Always
keep on this device" is set. Sims 4's script-mod loader rejects reparse points. Junctions and
symlinks inside OneDrive don't help — OneDrive's sync engine recreates the placeholder before Sims
4 reads it.

**Symptom hint:** `make help` reports a `MODS_DIR` under `OneDrive\Documents\...`, or
`find /mnt/c/Users/<u>/Documents` resolves to the OneDrive path.

**Fix:** disable OneDrive backup of Documents.
1. Right-click the OneDrive cloud icon in the Windows system tray.
2. **Settings → Sync and backup → Manage backup**.
3. Toggle **Documents** OFF, click **Stop backup**.
4. `C:\Users\<you>\Documents\` is now a real local folder. Existing files stay archived under
   `OneDrive\Documents\` — move `Electronic Arts\The Sims 4\` back to the local path.

The Makefile's detection prefers local `Documents` over the OneDrive copy, so once you have moved
the folder, `make install-mod` picks the right one on its own. `make help` shows which it resolved.

### 3. Script Mods Allowed got disabled

Sims 4 sometimes turns off **Script Mods Allowed** after a patch or a fresh game launch with a
brand-new user folder. The "Custom Content and Mods" checkbox alone is for `.package` files;
`.ts4script` files need both.

**Fix:**
1. Game Options → Other → ✅ **Custom Content and Mods** + ✅ **Script Mods Allowed**.
2. Apply changes.
3. **Fully quit Sims 4** to desktop and relaunch from Steam/EA. The setting takes effect at next
   launch, not immediately.

### 4. The .ts4script is in a subfolder too deep

Sims 4 only loads `.ts4script` files at depth 0 or 1 from the Mods folder. Acceptable:
`Mods/Sims4AI.ts4script` or `Mods/Sims4AI/Sims4AI.ts4script`. Rejected:
`Mods/Authors/Sims4AI/Sims4AI.ts4script`.

**Verify:** the Mods dialog inside Sims 4 lists your file. If it does, this isn't your problem.

---

## `cannot reach the Sims4AI server at http://127.0.0.1:8765`

**Cause:** the mod can't open a connection. In order of likelihood:

**1. The server isn't running.** `bun run dev`, from the repo root. It listens on 8765 (set by
`next dev -p 8765`, not by an environment variable).

**2. A stale `SIMS4AI_SERVER_URL` on the game's side.** That is the only override, and it defaults
to `http://127.0.0.1:8765`. On WSL it must be set in *Windows'* environment to have any effect —
and if it is set there to something wrong, unset it there. Nothing you export in a WSL shell
reaches the game either way.

**3. Leftover files from the deleted Python sidecar.** Old installs left `port`, `server_url` and
`token` files in `<SIMS4AI_HOME>`. Nothing reads them now, but delete them anyway so you are not
debugging against a file you think matters.

### WSL2 layout

Default WSL2 forwards `127.0.0.1:8765` from Windows-side processes into WSL automatically, and 8765
is the mod's default — there is nothing to configure. To verify, from **Windows** PowerShell with
`bun run dev` running in WSL:

```powershell
curl.exe http://127.0.0.1:8765/v1/health
```

`/v1/health` is the only endpoint that needs no API key, which is what makes it the right thing to
test with: a reply proves reachability without involving your key at all.

If that fails:
- Check `/etc/wsl.conf` doesn't have `[wsl2] localhostForwarding=false`.
- From Windows: `wsl --shutdown`, then reopen WSL — the forwarding rules rebuild on next start.

---

## `ai.status` reports a key problem

Two different failures, with two different messages.

**`no Sims4AI API key found — put one in …\.sims4ai\api_key`** — the file isn't there. There is
exactly one source for the key: `<SIMS4AI_HOME>/api_key`, sent as the `X-API-Key` header. No
environment variable, no fallback.

**`AUTH_TOKEN_MISMATCH` / "invalid or missing API key"** — the file is there and the server
rejected what's in it. The key is shown **once**, when you mint it; if you lost it, mint a new one.

**Fix:** mint a key at **`/settings`** in the control plane, then write it to the file:

```bash
mkdir -p ~/.sims4ai && printf 'PASTE_YOUR_KEY_HERE' > "$HOME/.sims4ai/api_key"   # or just press Install in /settings
```

Use `printf`, not `echo` — `echo` appends a newline.

**On WSL this path is wrong.** The Sims 4 is a Windows process: it resolves `~` and `SIMS4AI_HOME`
with *Windows'* home directory, never Linux's. Write the key to the Windows side:

```bash
mkdir -p /mnt/c/Users/YOURNAME/.sims4ai
printf 'PASTE_YOUR_KEY_HERE' > "$HOME/.sims4ai/api_key"   # or just press Install in /settings
```

`C:\Users\<you>\.sims4ai` and `/mnt/c/Users/<you>/.sims4ai` are the same directory — that shared
filesystem is the only channel both sides can reach. See [SETUP.md](SETUP.md#platform-b--wsl2-server--windows-game).

---

## `ai.status` reports "This Sim belongs to another account"

**Cause:** `NOT_YOUR_SIM`. The key authenticates fine, but it carries a different account id than
the one that owns this Sim. Sims are scoped to an account; the key says *whose*, the request says
*which*.

Usually you minted the key while signed in as a second account, or you re-created your account and
the old Sims still belong to the old one.

**Fix:** sign in as the account that owns the Sim, mint a fresh key at `/settings`, and write it to
`<SIMS4AI_HOME>/api_key`. `/sims` lists exactly the Sims the signed-in account owns — if the Sim
you are looking at in-game isn't in that list, the account is the wrong one.

---

## Sims never appear in `/sims`

**Cause:** the household roster is POSTed to `/v1/household` on **zone load**. Sitting at the main
menu never triggers it.

**Fix:** load into a lot. Every Sim in the household registers, and shows up in `/sims` grouped by
household.

If they still don't appear, the mod isn't loaded (see `ai.help` above) or its key is being
rejected — both surface in `ai.status`.

---

## A Sim is started but nothing happens

The mod is pushing events and the server is deciding not to act on them. Each of these is a
deliberate gate, and each records an outcome you can query:

| Outcome | Why |
|---|---|
| `unconfigured` | No model picked, or Start never pressed. A newly-registered Sim is default-off and must not spend a token until a human sets it up. |
| `disabled` | Someone pressed Stop. Different fact from `unconfigured`, hence a different row. |
| `off_lot` | The Sim is in a rabbithole the game does not simulate — there are no affordances to choose from. |
| `fast_forward` | Game speed is above 1. Autonomous decisions at speed are useless and expensive. |
| `capped` (`budget`) | The Sim hit its dollar budget, or its LLM-calls-per-hour ceiling. Both are set per Sim in `/sims`. |

```sql
SELECT ts, trigger, outcome, reason FROM research.decision ORDER BY ts DESC LIMIT 20;
```

**Only the Sim you have selected in-game is actually driven.** Every household Sim can be
configured and started, but the mod reports for the selected Sim alone — a second started Sim shows
as running and does nothing. That is a known limitation, not a fault.

Also note the mod pushes on game events *and* on a 90-second heartbeat, so a started Sim on a
loaded lot should show activity within two minutes even if nothing is happening around it.

---

## The model is never called

**Cause:** no provider credential for the account that owns the Sim, or no model on the Sim.

Provider keys are **not** in `.env`. They are per-user and stored in the database — `.env` holds
exactly three variables (`NEXT_PUBLIC_APP_URL`, `DATABASE_URL`, `BETTER_AUTH_SECRET`) and none of
them is a provider key.

**Fix:** sign in, go to **`/settings`**, paste your OpenRouter key. Then in `/sims`, open
**Configure** and choose a text-and-tool-capable model from the searchable list OpenRouter makes
available to that key. If the list reports that the key is missing or rejected, replace it in
`/settings` and retry. Check what the provider actually said:

```sql
SELECT ts, model, outcome, error FROM research.llm_call ORDER BY ts DESC LIMIT 20;
```

- **401 / 403** — key invalid, expired, or billing-blocked. Verify at https://openrouter.ai/keys.
- **400 `model not found`** — a previously saved model was removed or renamed. Open Configure and
  choose a current model from the refreshed list.
- **429** — rate-limited or out of credits. Wait, top up, or switch models.

---

## In-game replies are slow

**A cloud LLM round-trip takes 1-3 seconds per reply.** That's normal — it's a real LLM call. The
cheat console shows `[Sims4AI] <Sim> is thinking...` while it's in flight.

The in-game HTTP client waits **25 seconds** and then gives up; you'll see a failed-request error
in the cheat console. A slow model, a cold start, or a reasoning model with a long thinking budget
can all cross that line. Latency per call is recorded:

```sql
SELECT ts, model, latency_ms, total_tokens FROM research.llm_call ORDER BY ts DESC LIMIT 20;
```

---

## `bun run db:up` hangs, or the port is taken

`db:up` waits on the container healthcheck (`docker compose up -d --wait`). Check Docker is
running, and that nothing else holds host port **55433** — that is the published port for the
`sims4ai-db` container (`postgres:18-alpine`), chosen to avoid colliding with a system Postgres on
5432. If you change it in `docker-compose.yml`, change `DATABASE_URL` in `.env` to match.

`bun run db:stop` pauses PostgreSQL. The container and your data both survive; `bun run db:up`
brings it back exactly as it was.

There is deliberately no `db:down`. `docker compose down` **removes** the container — the named
volume survives, so no data is lost, but the container disappearing looks indistinguishable from
a destroyed database, and it is far too easy to read `down` as the opposite of `up`. The only
destructive command is `bun run db:reset`, which says what it does.
`bun run db:reset` destroys the volume and rebuilds from migrations; that is unrecoverable and
deletes every recorded run.

---

## Port 8765 is already in use

The dev server's port is fixed by `next dev -p 8765` in `apps/control-plane/package.json`, and 8765
is also the mod's default and what WSL2 forwards. If something else holds it, free it — that is far
less work than moving the port, which means changing the dev script, `NEXT_PUBLIC_APP_URL` (auth
callbacks are built from it, and a mismatch breaks sign-in), and setting `SIMS4AI_SERVER_URL` on the
*game's* side.

---

## "I edited the mod but my changes aren't taking effect"

Sims 4 only loads `.ts4script` files at game launch. Editing the `.py` source in your repo doesn't
change anything in-game until you:

```bash
make install-mod    # recompiles .pyc + copies into Mods folder
```

Then **fully quit and relaunch** Sims 4.

Server-side edits need no such thing — `bun run dev` hot-reloads.

---

## Reading the record

Everything is in PostgreSQL: `sim.*` for operational state, `research.*` for the append-only
record, `auth.*` for accounts and keys. There is no log file to tail — the record *is* the log, and
it includes the events that were gated and never reached the model.

```bash
bun run db:studio                      # Drizzle Studio
psql "$DATABASE_URL"                   # or straight SQL
```

```sql
-- what the Sim did today, and why
SELECT ts, trigger, outcome, action_label, used_llm, reason
FROM research.decision ORDER BY ts DESC LIMIT 50;

-- what it cost, per model
SELECT model, count(*), sum(total_tokens), sum(cost_usd)
FROM research.llm_call GROUP BY model;

-- did the actions it chose actually work?
SELECT status, count(*) FROM research.tool_call GROUP BY status;
```

---

## Diagnosing further

If you find a failure mode that isn't covered here, please open an issue with:
- Output of `make help` (it prints the resolved `MODS_DIR`) and `bun run smoke`,
- The last few rows of `research.decision` around the failure,
- The exact cheat command you typed,
- Game version (Game Options → About).
