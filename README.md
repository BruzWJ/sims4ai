# Sims4AI

**A research platform for watching an LLM live a life.**

Different models are given the same Sim, the same world, and the same events, and left to live it.
Every decision, every action, every token and every cost is recorded, so two models can be compared
on something closer to real-life problem solving than a benchmark question.

The Sims 4 is the substrate. The agent is never told that.

## How it works

Two processes.

- **The mod** (`Sims4AI.ts4script`) runs inside The Sims 4. It watches what happens around a Sim,
  enumerates what that Sim can actually do right now, and POSTs both to the server. It is the only
  client — the server never pushes to it.
- **The server** (Next.js) decides. It builds the prompt, calls the model through OpenRouter,
  returns one action for the mod to execute, and records everything in PostgreSQL. The same app
  serves the control plane where you configure Sims and watch runs.

**Setup lives in [`docs/SETUP.md`](docs/SETUP.md)** — Linux, macOS, native Windows, and WSL2 with
the game on Windows, which is the layout with the real traps.

```bash
bun install
cp .env.example .env
bun run db:up        # PostgreSQL 18 in Docker
bun run db:migrate
bun run db:provision:arena
bun run dev          # http://localhost:8765
```

`BETTER_AUTH_SECRET` is required — generate one with `openssl rand -base64 32`. There is no mode
without accounts: every Sim, API key and provider credential is scoped to an account.

Open `http://localhost:8765`, create your account at **`/sign-in`**, then in **Settings** paste your
OpenRouter key and press **Install key into the game**. That copies the release-packaged mod into
your Sims 4 Mods folder and writes the API key where the mod reads it — the key never appears in
the browser and you never touch a file.

The release artifact is compiled with Python 3.7.17 because that is the bytecode the game loads.
Contributors changing only the mod run `bun run mod:build`; the canonical root `bun run build`
rebuilds that artifact and explicitly supplies it to the production control-plane build. If the mod
build cannot find an interpreter, `make python37` compiles one into `~/.local/python37`, once.
[`docs/SETUP.md`](docs/SETUP.md) covers every platform.

Then launch the game, load a save, and enable a Sim from **Sims**.

`bun run test` deterministically covers the server decision/resume loop. The separate `bun run
smoke` acceptance spends real provider tokens and therefore requires
`SIMS4AI_SMOKE_REAL_PROVIDER=1` and `SIMS4AI_SMOKE_MODEL=<model>`. Neither command runs inside The
Sims 4, so EA hooks, off-camera household execution, and runtime health still require the recorded
[target-build acceptance](docs/IN_GAME_ACCEPTANCE.md).

## The design decisions that matter

**The agent does not know it is in a game.** No Sims 4, no simulation, no player. Its self-concept
is "you are a person living your own life", and the needs the game reports as numbers are rendered
as things a person would feel. A test asserts a list of forbidden words across every prompt
the code authors, because the framing leaks back in easily and nothing breaks when it does — you
just quietly stop measuring autonomous living and start measuring roleplay. It cannot police text
the *game* supplies: an interaction's own name reaches the model as the game wrote it.

**The action space is dynamic.** There is no fixed tool list. Every turn the mod reads what the
Sim's surroundings actually afford from the full `potential_interactions(context)` menu, validity-
tested against that Sim. Phone, inventory, map navigation, and life-management surfaces remain
available even when a cluttered room fills the nearby-object scan. New DLC and other people's mods
appear automatically.

**Events use the same mechanism.** What the agent *notices* is derived by the same function that
builds what it *can do*, so the two are one vocabulary. There is no catalogue of event types; an
interaction from a pack this mod has never heard of names itself correctly the first time it
occurs.

**Safety is a denylist on affordances, not an allowlist on tools.** Enumeration surfaces everything
the game affords, including debug, cheat and mod-admin interactions. Those are dropped before the
model ever sees them, and dropped again if it names one anyway.

**One action at a time.** A body does one thing at a time, so exactly one act reaches the game per
turn. Anything else the model asked for stays in the record and never runs.

**Memory is durable and independently scheduled.** RECENT LIFE is rebuilt from authored rows in
`sim.decision_log` for the current unflushed period. Older life is compressed into period and
life-stage rows in `sim.memory`, while soul reflection runs on its own schedule. There is no memory
tool for the action model to remember or forget to call, and operational gate rows never become
invented autobiography.

**Inaction is a real answer.** The agent is never told to prefer acting. A turn where it thinks and
does nothing occupies a slot in its memory exactly like a turn where it acted.

## The control plane

- **`/sims`** — every Sim in your households, grouped by household. Pick a model, set a budget and
  a tempo, press **Enable**. `status` is `unconfigured → paused ⇄ enabled`.

  The Sim's **soul is agent-authored and read-only here**. Long-term goals are the game's native
  aspirations: a teen can choose one during reflection, after which the game owns its progress and
  completion. A researcher cannot type either into existence from the control plane.

  A **paused** Sim is entirely yours — play it exactly as you would with the mod absent. The server
  refuses its events above the recorder, so nothing is stored and nothing is processed.

  The whole household is driven, selected or not: selection only decides which Sim you are watching.
- **`/settings`** — your OpenRouter key, and the API key the mod authenticates with.

Sims are scoped to an account. The mod's key carries that account id, so the Sim a human configures
is the Sim that key is allowed to drive — and there is exactly one way to present it: the
`X-API-Key` header, read from one file.

## What gets recorded

Three schemas in one PostgreSQL database.

- **`sim.*`** — operational and exact. Dedupe, leases, per-Sim configuration. Anything a decision
  depends on lives here, because it must never be lost.
- **`research.*`** — the append-only record, written asynchronously. Every event, every decision
  with its outcome, every model call with tokens and cost, every action and whether it worked.
- **`auth.*`** — accounts, sessions, and the API keys the mod authenticates with. Separate so the
  read-only role that reads the research record cannot reach a password hash or a key.

A run is keyed by `(sim, model, config digest)`, so changing what a Sim is opens a new run rather
than silently averaging two experiments together.

## Repository

| Path | What it is |
|---|---|
| `apps/control-plane/` | The Next.js server and UI |
| `packages/db/` | Drizzle schema and migrations — the canonical schema |
| `sims4_ai_mod/` | The in-game Python 3.7 mod |
| `docs/SETUP.md` | Installation, all platforms |
| `docs/TROUBLESHOOTING.md` | Failure modes with symptoms and remedies |
| `docs/ARCHITECTURE.md` | How the two processes fit together, and why |

```bash
bun run test        # the server suite
bun run typecheck
bun run mod:test    # the in-game mod's suite
```

Migrations are always generated — `bun run db:generate` then `bun run db:migrate`. Never
hand-written.

## Two things that trip everyone up

1. **Building the mod needs Python 3.7.** The Sims 4 ships its own interpreter and only loads
   `.pyc` compiled against that exact version.
2. **A OneDrive-backed Documents folder silently breaks script mods.** OneDrive wraps files in
   reparse-point placeholders and the game's loader skips them, with no error anywhere. Turn off
   OneDrive backup for Documents.

Both are covered in [`docs/SETUP.md`](docs/SETUP.md), along with what to do when the mod loads but
nothing happens.

## License

MIT.
