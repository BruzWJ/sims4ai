# Sims4AI — Troubleshooting

Specific failure modes and the fixes that work for them, ordered by how often we hit each one.

There are two processes and the mod is the only client — it pushes, the server never calls into the
game. Start by separating deterministic server checks from the opt-in live-provider acceptance:

```bash
bun run test
bun run dev     # in one terminal
SIMS4AI_SMOKE_REAL_PROVIDER=1 SIMS4AI_SMOKE_MODEL=<model> bun run smoke  # in another
```

`bun run smoke` spends real tokens and drives the installed-mod HTTP wire through household sync,
gates, an initial decision, and busy/idle results. Green verifies the server, database, and a
measured provider call. It cannot validate EA hooks, household observation, or execution inside The
Sims 4; complete the in-game checks in Setup before concluding that a remaining fault is mod-side.

---

## `bun run mod:build` fails: "Python 3.7 not found"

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
bun run mod:build
```

`build.py` uses `PYTHON37` when set, then `python3.7`/`python37` on PATH, then
`~/.local/python37/bin/python3.7`. After `make python37` it finds the last one on its own, and the
target is a no-op if the interpreter is already built.

If you have 3.7 somewhere else, point at it explicitly:

```bash
PYTHON37=/path/to/python3.7 bun run mod:build
```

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
lookup order is local `Documents` → `OneDrive\Documents` — local wins
deliberately, see [OneDrive](#2-the-mods-folder-is-onedrive-redirected).

---

## Everything happens twice

**Symptom:** each in-game event produces two events, two decisions, two of everything in the
record — and burns twice the budget.

**Cause:** two copies of `Sims4AI.ts4script` are loaded from different Mods subfolders. Sims 4 loads
every script archive it finds, so both copies attach their hooks.

**Fix:** keep exactly one `Sims4AI.ts4script` in the Mods tree and restart the game.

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

**`AUTH_KEY_MISMATCH` / "invalid or missing API key"** — the file is there and the server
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

First check whether the event crossed the lived-decision boundary. These requests deliberately
produce **no `decision` row at all**:

| No-row gate | Why |
|---|---|
| Unconfigured or paused Sim | A newly registered Sim is default-off; a paused Sim is entirely under player control. |
| Tempo-throttled routine event | The Sim's configured minimum response interval has not elapsed. |
| Busy heartbeat | The heartbeat found an interaction already running, so there is no new idle decision to make. |

Once admitted, world and concurrency gates are recorded with distinct outcomes:

| Recorded outcome | Why |
|---|---|
| `off_lot` | The Sim is in a rabbithole the game does not simulate — there are no affordances to choose from. |
| `fast_forward` | Game speed is above 1. Autonomous decisions at speed are useless and expensive. |
| `deduped` | The same event delivery was already admitted. |
| `budget` | The dollar budget or LLM-call ceiling blocked another model call, but a critical visible motive may still dispatch a deterministic survival action. |
| `no_actions` | A legitimate fallback was needed, but the live menu contained no eligible action. |

```sql
SELECT ts, caused_by, outcome, description FROM decision ORDER BY id DESC LIMIT 20;
```

Every enabled Sim in the active household is driven independently, selected or not. Selection only
scopes interactive commands such as `ai.chat` and `ai.status`; it does not decide whose autonomous
events are observed or executed.

Also note the mod pushes on game events *and* on a 90-second heartbeat, so a started Sim on a
loaded lot should show activity within two minutes even if nothing is happening around it.

---

## The model is never called

There are three distinct states: no physical attempt started, an attempt started but failed or is
still pending, or a provider response returned. Check them in that order — they are all three the
same `llm_call` row at different points in its life. One row is `INSERT`ed **before** the call, under
the per-Sim rate mutex, and `UPDATE`d after it with the served model, tokens and cost, so an attempt
that never came back still leaves the row that proves it started (`outcome = 'pending'`), and one
that failed leaves it with `outcome = 'error'`.

Provider keys are **not** in `.env`. They are per-user and stored in the database. The three
runtime variables are `NEXT_PUBLIC_APP_URL`, `DATABASE_URL`, and `BETTER_AUTH_SECRET`; the only
additional template value is the isolated `SIMS4AI_TEST_DATABASE_URL` used by test tooling. None
of them is a provider key.

**1. No attempt:** inspect the current Sim configuration and only the existence of its credential
(never select the secret value). The same request's `decision.error` explains admission, budget, or
missing-model failures that occurred before a provider attempt:

```sql
WITH configured AS (
  SELECT s.*,
    coalesce(s.params->>'credential_key',
      upper(regexp_replace(coalesce(s.provider, 'openrouter'), '[^A-Za-z0-9]', '_', 'g'))
      || '_API_KEY') AS credential_key
  FROM sim AS s
  WHERE s.player_id = 'PLAYER_ID' AND s.sim_id = 'SIM_ID'
)
SELECT c.status, c.provider, c.model, c.credential_key,
  EXISTS (
    SELECT 1 FROM user_setting AS setting
    WHERE setting.user_id = c.user_id AND setting.key = c.credential_key
      AND nullif(btrim(setting.value), '') IS NOT NULL
  ) AS credential_configured
FROM configured AS c;

SELECT decision.ts, decision.outcome, decision.error
FROM decision
WHERE decision.player_id = 'PLAYER_ID' AND decision.sim_id = 'SIM_ID'
ORDER BY decision.id DESC LIMIT 20;
```

Sign in, put the OpenRouter key in **`/settings`**, then choose a text-and-tool-capable model under
the Sim's **Configure** dialog.

**2. Attempt started:** every physical attempt is one `llm_call` row inserted before the call, so
`count(*)` over the last hour *is* the per-hour cap — nothing to reconcile, nothing lagging:

```sql
SELECT count(*) AS calls_last_hour
FROM llm_call
WHERE player_id = 'PLAYER_ID' AND sim_id = 'SIM_ID'
  AND started_at >= now() - interval '1 hour';
```

The same rows are the provider-health chain. `outcome` is the attempt's own lifecycle — `pending`
until the call returns, then `ok` or `error` with the reason in `error`:

```sql
SELECT call.started_at, call.completed_at, call.outcome, call.error,
  call.provider, call.requested_model, call.served_model,
  run.model AS run_model, run.config_digest
FROM llm_call AS call
JOIN run ON run.run_id = call.run_id
WHERE call.player_id = 'PLAYER_ID' AND call.sim_id = 'SIM_ID'
ORDER BY call.id DESC LIMIT 20;
```

- **401 / 403** — key invalid, expired, or billing-blocked. Verify it at https://openrouter.ai/keys.
- **400 `model not found`** — choose a current model from the refreshed Configure list.
- **429** — rate-limited or out of credits. Wait, top up, or switch models.

Attempts are never replaced, so the whole chain stays readable. `ai.status` reports health from the
newest attempt **belonging to the run the Sim is on now** — the run *is* the `(Sim, model,
config_digest)` triple, so a model or configuration change moves to a different run and the older
attempts stop counting as evidence for it. A configuration that has never been run has no row at
all, and reports as unmeasured rather than unhealthy.

**3. Response returned:** the same row gains its served model, tokens, cost, and latency in the
`UPDATE` that closes the attempt. Recording is synchronous with the turn, so there is no flush to
wait for — if the row still says `pending`, the call itself has not come back:

```sql
SELECT call.completed_at, call.served_model, call.finish_reason,
  call.latency_ms, call.total_tokens, call.cost_usd
FROM llm_call AS call
WHERE call.player_id = 'PLAYER_ID' AND call.sim_id = 'SIM_ID' AND call.outcome = 'ok'
ORDER BY call.id DESC LIMIT 20;
```

`cost_usd` is what the provider billed for that exact generation, taken verbatim, so the Sim's
lifetime spend — the number the budget gate compares against — is just the sum:

```sql
SELECT coalesce(sum(cost_usd), 0) AS lifetime_usd
FROM llm_call WHERE player_id = 'PLAYER_ID' AND sim_id = 'SIM_ID';
```

---

## In-game replies are slow

**A cloud LLM round-trip takes 1-3 seconds per reply.** That's normal — it's a real LLM call. The
cheat console shows `[Sims4AI] <Sim> is thinking...` while it's in flight.

The installed in-game HTTP client has a fixed **25-second** transport limit. The server shares one
absolute cutoff across every reflection and decision in that request: generative work stops at
**20 seconds**, preserving five seconds for survival fallback, durable settlement, and the response.
A slow model, cold start, or long reasoning budget can therefore yield a safe fallback rather than
an abandoned action. Latency for provider calls that actually started is recorded:

```sql
SELECT started_at, served_model, latency_ms, total_tokens
FROM llm_call ORDER BY id DESC LIMIT 20;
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
destructive command is `bun run db:destroy`, which says what it does.
`bun run db:destroy` destroys the volume and rebuilds from migrations; that is unrecoverable and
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

Everything is in PostgreSQL, in one `public` schema — 20 tables, all written in the same
transaction as the turn they describe (ARCHITECTURE.md §7). There is no log file to tail — the record
*is* the log, and there is no writer queue behind it either: a row you cannot see is a turn that did
not happen, not one still waiting to be flushed. It includes admitted events that were gated before
the model (off-lot, fast-forward, dedupe, and budget/rate handling). Unconfigured or paused requests,
tempo-throttled routine events, and busy heartbeats stop before the recording boundary and
intentionally leave no row.

```bash
bun run db:studio                      # Drizzle Studio
psql "$DATABASE_URL"                   # or straight SQL
```

```sql
-- what the Sim did today, and why
SELECT d.ts, d.caused_by, d.outcome, d.action_label, d.description,
  EXISTS (SELECT 1 FROM llm_call AS c WHERE c.decision_id = d.id) AS used_llm
FROM decision AS d ORDER BY d.id DESC LIMIT 50;

-- what it cost, per model actually served
SELECT served_model, count(*), sum(total_tokens), sum(cost_usd)
FROM llm_call WHERE outcome = 'ok' GROUP BY served_model;

-- did the actions it chose actually work?
SELECT status, count(*) FROM decision
WHERE dispatch_id IS NOT NULL GROUP BY status;
```

The last one used to read a separate tool-call table. There isn't one: a dispatch was only ever the
`decision` it belongs to, so `decision.dispatch_id` names the wire hop and `decision.status` is what
the game reported back about it.

---

## Diagnosing further

If you find a failure mode that isn't covered here, please open an issue with:
- Output of `make help` (it prints the resolved `MODS_DIR`) and `bun run smoke`,
- The last few rows of `decision` around the failure,
- The exact cheat command you typed,
- Game version (Game Options → About).
