# Sims4AI — Architecture

**What actually exists**, verified against the code. Sims4AI is a research platform: different LLMs
are each given a Sim and left to live it, and every event, decision, token and cost is recorded so
the models can be compared on something closer to real-life problem solving than a benchmark
question.

The Sims 4 is the substrate. **The agent is never told that** — no game, no simulation, no player
appears anywhere in the prompt.

For the invariants (each with the defect it came from and the test that catches it) see
[`PORTING.md`](PORTING.md). For the verified Sims 4 engine API see
[`AUTONOMY-api-verified.md`](AUTONOMY-api-verified.md). To install and run, see
[`SETUP.md`](SETUP.md); for failure modes, [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md).

---

## 1. Two processes

| | Mod (`sims4_ai_mod/ai_sim_mod/`) | Control plane (`apps/control-plane/`) |
|---|---|---|
| Runs in | The Sims 4 process | Node, `next dev -p 8765` |
| Language | Python 3.7, **stdlib only** | TypeScript, Next.js App Router |
| Talks to | the server over HTTP | PostgreSQL 18, OpenRouter |
| Auth | sends `X-API-Key` from one file | verifies it with better-auth |

The game cannot import third-party packages, so the mod is stdlib-only and every dependency lives
on the server. **The mod is the only client and it always pushes** — the server never initiates a
connection to the game ([`PORTING.md`](PORTING.md) §G). That single fact shapes the agent loop: an
action is dispatched on the response to the mod's own request and its outcome arrives on a *later*
request, so any turn that acts is necessarily split in two.

The mod calls `/v1/...` with no `/api` prefix and ships compiled inside the player's install, so the
wire protocol cannot be changed on our schedule. Routes live under `app/api/v1/*` and a rewrite in
[`next.config.ts`](../apps/control-plane/next.config.ts) makes them reachable at the path the mod
actually uses.

The same Next app serves the browser UI where a human configures Sims and watches runs.

## 2. The loop

```
game event  ──POST /v1/events──►  gates ──► ROUTINE ──► drive layer (no LLM)
                                        └─► everything else ──► LLM decision
                                                                     │
                          ◄── tool_calls: act(action_id) ────────────┘
  execute in game
       │
       └──POST /v1/tools/result──►  resume the turn ──► record
```

**Two speeds.** Routine events (the idle pump, heartbeat, work window, spawn/start) are answered by
a deterministic need-utility layer with **no model call on the request path** — they are the bulk of
traffic, and paying for "the Sim ran out of things to do" is how an unattended run burns a budget
overnight. Everything else runs the budgeted model path. The split is `ROUTINE_EVENTS` in
[`decide.ts`](../apps/control-plane/lib/decide.ts):

- `queue_idle` · `session_start` · `sim_respawn` · `heartbeat` · `work_window`

Every other type — and types are *derived from affordances*, not enumerated (§3) — takes the LLM
path.

**The second half.** When the model acts, the half-finished turn is parked in `sim.pending` before
the response is returned, and [`agent.ts`](../apps/control-plane/lib/agent.ts) resumes it when
`/v1/tools/result` reports what the game did. Without it the model never learns whether the thing it
chose actually happened, and an action that came back `gone` looks exactly like one that succeeded.
The resume is a real model call, so an LLM-driven action costs **two** — both counted
([`PORTING.md`](PORTING.md) §A4).

## 3. The action space is dynamic — and so are the events

There is **no fixed tool catalog and no catalogue of event types**. The mod enumerates what the game
currently affords (`_super_affordances`, phone and relation-panel affordances), tests each against
the Sim with `sim.test_super_affordance`, and ships the live menu with every event
([`available_actions.py`](../sims4_ai_mod/ai_sim_mod/available_actions.py)). The AI chooses with a
single tool — `act(action_id)` — whose `action_id` enum *is* the current menu, so it can only pick
something the game offers right now. New packs and other people's mods work with no server change.

`describe()` is **THE single shared derivation**, used for both halves of the loop:

- `snapshot()` calls it for every affordance the Sim *could* invoke → the action menu;
- [`event_hooks.py`](../sims4_ai_mod/ai_sim_mod/event_hooks.py) calls it for every affordance any
  Sim *does* invoke nearby → the event type and payload.

So "what the agent can do" and "what the agent notices happening" are one vocabulary produced by one
piece of code. Two derivations would drift silently: the Sim would witness an event described one
way and be offered an action described another, with no way to tell they were the same thing in the
world. An interaction from a pack the mod has never heard of names itself correctly the first time
it occurs.

Perception is hooked on `AffordanceObjectPair.execute_interaction`, not
`Sim.push_super_affordance`. The engine's own autonomy never goes through the latter, so the mod saw
only what it and the player pushed and was blind to every autonomously-chosen interaction in the
zone — a Sim could be surrounded by activity and perceive silence. The AOP hook also carries
`is_autonomous`, which is what lets the record separate an action the model chose from one the
engine chose while the model was thinking.

**Driving is selection-independent.** `driven()` returns every Sim this install may live, not the
one the player has selected; selection is a camera, not a life-support switch. Debounce is keyed
`(sim_id, event_type)` so a household does not take turns, with a small global floor on the world
hook alone as flood protection — that hook fires on the simulation thread for every affordance push
in the zone, and a party is thousands of them.

## 4. The prompt is layered, and the game is invisible

[`prompts.ts`](../apps/control-plane/lib/prompts.ts) assembles the system prompt from labelled
layers in a fixed order:

| # | Layer | Why here |
|---|---|---|
| 1 | SELF | "You are a person living your own life." There is exactly one self-concept |
| 2 | CHARACTER SHEET | stable — traits, age, career, skills, ties, the human-authored profile |
| 3 | RIGHT NOW | volatile — mood, needs, what you're doing, time, funds |
| 4 | GOALS & ROUTINE | direction |
| 5 | RECENT LIFE | the continuity layer (§5) |
| 6 | ACTION MENU | what the Sim can actually do right now |
| 7 | EVENT | **last, always** — closest to the generation boundary |

Identity is stated once, up top, so the model spends its attention on "what should I do" rather than
"who am I". Empty sections are omitted entirely, never rendered as a bare header.

**No game, simulation or player framing may appear in any of it.** Needs the game reports as numbers
are rendered as things a person would feel; build mode becomes "the walls and furniture around you
are being rearranged", with no operator behind it. `ai.chat` is reframed as an *intrusive thought*
the Sim may act on or dismiss, never a command — a player-directed Sim is not living its own life,
so that would not be an arm of the experiment but a corrupted one. A test asserts a list of
forbidden words across every prompt the code authors. It cannot police text the *game* supplies: an
interaction's own name reaches the model as the game wrote it.

## 5. RECENT LIFE is the only memory

[`recent-life.ts`](../apps/control-plane/lib/recent-life.ts). The Sim carries its last **24 events**
— what happened, what it did, why, and how that turned out — **rebuilt from `research.decision` on
every turn**. Nothing is persisted as memory. There is no memory table and no memory tool, so no
model can forget to write its memory or buy more of it by being verbose. Every model gets the same
window on the same terms.

- **Kept:** any turn the *Sim* lived through — it acted, or it thought and let it pass. A thought
  occupies a slot exactly like an action and ages out the same way.
- **Dropped:** turns the *server* refused before anything happened (fast-forward, off-lot, deduped,
  budget, no-actions). Essential to the record, no part of anyone's lived experience.

The predicate is "did the Sim do or think something", **not `used_llm`**: the drive layer records
`usedLlm: false` and produces most of what the Sim does, so filtering on it excluded every action
the Sim took on its own initiative from its own memory.

A failed action is marked; a successful one is not, and `dispatched` is not a failure — it is the
normal state of the most recent action, whose result arrives on a later request.

The window is bounded by `abs_ticks`, the monotonic tick count, and **cannot** be bounded by
`sim_day`: the game's `DateAndTime.day()` is a weekday index that wraps 0..6, so bounding on it
emptied the window every Sunday and never caught a reload landing on the same weekday. When a player
loads an earlier save the clock goes backwards; the bound is what stops the Sim "remembering" a
future the reload undid.

## 6. The decision path

[`decide.ts`](../apps/control-plane/lib/decide.ts). Gates run cheapest-first, and **the order is the
design** — each one below was a real defect once.

| # | Gate | Outcome when it fires |
|---|---|---|
| 1 | scope has a real `player_id` + `sim_id` (`"0"` is the mod's no-Sim sentinel) | `no_sim` |
| 2 | the key's tenant owns this Sim | **403, nothing recorded** |
| 3 | — *register the Sim, set run identity, `trace.begin()`* — | *from here everything is recorded* |
| 4 | `status = running` | `disabled` / `unconfigured` |
| 5 | on lot | `off_lot` |
| 6 | `game_speed <= 1` | `fast_forward` |
| 7 | **tempo** — `min_response_interval_s` since the last decision | `throttled` |
| 8 | **dedupe claim** — one claim per `(scope, dedupe_key)` | `deduped` |

Then, on the LLM path only: cumulative USD budget → per-hour call cap → lease. On the drive path: a
loop guard that refuses the same action after `max_consecutive` in a row.

Two orderings inside that list are load-bearing:

- **Ownership before the record, everything else after.** An ownership refusal is an authentication
  failure, not a decision outcome. Recording it would let anyone holding *any* valid key inject rows
  into another tenant's research record just by naming their `player_id` (§F3).
- **The tempo gate sits above the claim, because it must not write.** A throttled event is one the
  Sim was too busy to notice; burning its dedupe key would silently swallow the next real occurrence
  once the interval passed. It also sits above the drive/model split: it paces *responses*, not paid
  calls. `max_llm_calls_per_hour` already caps spend — this is the different question of whether a
  person would plausibly react to six things in the same second, which is exactly what the world
  hook produces on a busy lot.

A dedupe key the mod did not supply is derived once, for every event type:
`${type}:${sim}:${sim_day}:${sim_hour}`. There is no per-type table, because there is no longer any
such thing as a known event type. It is never keyed on `event_id` — the mod reuses that on retry.

## 7. Storage: one PostgreSQL, three schemas

[`schema.ts`](../packages/db/schema.ts) is the canonical definition; `packages/db/drizzle/` holds the
generated migrations, which are never hand-written. Connection is postgres.js through Drizzle
([`client.ts`](../packages/db/client.ts)); every query that matters is hand-written SQL.

### `sim.*` — operational (synchronous, exact)

**Anything the next prompt or the next gate depends on MUST live here.** The research writer batches
and may drop; a gate reading a droppable table would let a Sim act at a rate its own record could not
reproduce.

| Table | Purpose |
|---|---|
| `dedupe` | one claim per `(scope, dedupe_key)` so an event and the reconciling heartbeat never double-act |
| `decision_log` | the pacing clock, loop guard, recent-action novelty damping |
| `lease` | at most one model decision in flight per Sim |
| `llm_call` | rate counter for the per-hour budget — **timestamps only** |
| `pending` | the parked turn, for the tool round-trip (survives a server restart) |
| `config` | per-Sim identity and settings: model, budget, tempo, and the Sim-written `soul` |
| `goal` | one row per life achievement the Sim chose; `added_at`/`achieved_at` timeline |
| `setting`, `user_setting` | global and per-user settings — **including provider credentials** |

`claim()` and `acquireLease()` are **single atomic statements**
([`ledger.ts`](../packages/db/ledger.ts)). Splitting them back into read-then-write would break them:
every statement is an `await`, so two events could both observe "free" and both proceed.

A Sim registers itself `unconfigured` and will not act until a human picks a model and presses start.

### `research.*` — the experimental record (asynchronous, append-only)

Written in batches off the request path by [`recording/`](../apps/control-plane/lib/recording), so a
slow database can never delay a decision. `emit` is synchronous, non-blocking and non-raising; the
queue is bounded and drops are counted; a poison record is retried alone rather than costing its
batch.

| Table | Holds |
|---|---|
| `sim` / `run` / `session` | who, under which model+config, in which process |
| `game_event` | every event received, **before any gate** |
| `decision` | one row per request outcome, gated ones included |
| `llm_call` | usage, cost, latency, raw response, prompt layers |
| `tool_call` | the dispatched action and what the game reported back |
| `observation` | needs, mood, career, relationships snapshot |
| `text_blob` | content-addressed store for repeated text |

**A run is the unit of comparison**, keyed by `(sim, model, config_digest)` — changing the model *or*
the configuration opens a new run, so two models are never averaged together. A partial unique index
enforces at most one open run per key, in the database.

Why the split: `sim.llm_call` counts *that* a call happened, synchronously, because the per-hour gate
must be exact. What it **cost** lives once in `research.llm_call`. Storing cost in both is how they
drift apart. (The cumulative USD budget does read `research.llm_call`, deliberately: it is a
slow-moving number and can tolerate a flush interval of lag, where the call cap cannot.)

### `auth.*` — tenancy

Owned by better-auth ([`auth-schema.ts`](../packages/db/auth-schema.ts)): accounts, sessions, and the
API keys the mod authenticates with.

**`research.*` is readable by a read-only Arena role, so it must never hold a credential.** That is
why provider keys live in `sim.user_setting` and password hashes in `auth.*` — neither schema is
granted to that role, so a query that would leak them cannot be issued in the first place.

## 8. What gets recorded

Every request outcome, including the ones that never reach a model — otherwise "the model chose to do
nothing" and "the model was never asked" look identical in the data.

`act` · `drive` · `noop` · `deduped` · `disabled` · `unconfigured` · `no_sim` · `off_lot` ·
`fast_forward` · `throttled` · `no_lease` · `budget` · `loop_guard` · `no_actions` ·
`rejected_action` · `error`

The wire vocabulary is deliberately coarser than the record's — `noop` on the wire covers four
distinct outcomes. Four worth knowing:

- **`fast_forward`** — the *engine* refused, because the player fast-forwarded. Recording it as a
  plain noop would credit the model with a decision it never made.
- **`rejected_action`** — the model named an action the game never offered. Filed under plain `noop`
  this would hide a real per-model failure mode inside the do-nothing bucket.
- **`throttled`** — the Sim was still busy living the last thing. Distinct from `deduped` (the same
  event twice) and from `budget` (out of money); collapsing it into either would hide how much of a
  run the world simply outran.
- **`unconfigured` vs `disabled`** — a Sim nobody set up, versus one a human deliberately switched
  off. Different facts.

A crash is an outcome too, recorded as `error` and answered **200**: the mod raises on any non-2xx
inside the game's tick, so a server fault would otherwise become a visible game fault.

## 9. Safety and security invariants

**Safety is a denylist on affordances, not an allowlist on tools.** Enumeration surfaces everything
the game affords, including death, debug, cheat and mod-admin interactions. Two layers, both in
[`actions.ts`](../apps/control-plane/lib/actions.ts), and the second is not optional:

1. `isBlocked()` withholds dangerous/debug/cheat/mod-admin affordances from the menu — label regex,
   compacted brand stems (`wicked`, `mccc`, `basemental`…), category substrings, plus any per-Sim
   extra patterns.
2. `safeActCalls()` drops any `action_id` the model returns that was not on the menu it was given.
   Shaping the menu alone is insufficient — models name ids they were never offered.

`safeActCalls` also **caps the model to exactly one action per turn**. A body does one thing at a
time, and nothing downstream can undo a second dispatch: two acts meant the Sim was told to cook and
to sleep in the same tick and the game resolved that race however it liked, while
`research.decision` — named after the first call — claimed one action had been taken. The cap lives
in that one function precisely because both the first turn and the resumed turn pass through it.
Nothing is lost from the record: the model's full reply is stored verbatim on `research.llm_call`, so
"how often does this model try to do several things at once" stays answerable.

**Tenancy comes from the verified API key and never from the request body.** The body's `scope` says
*which* Sim; the key says *whose*. A `player_id` is claimed by the first tenant to present it and
bound to them from then on, so a valid key naming another tenant's `player_id` is refused with 403
([`auth.ts`](../apps/control-plane/lib/auth.ts)).

**Key verification fails closed.** A transient database error during verification returns `null`,
which the routes must treat as 401 — failing open would turn it into open access to every tenant's
Sims. There is one accepted header, `X-API-Key`, and one file the mod reads it from.

**Default-safe.** A Sim that auto-registers is `unconfigured` and inert; it cannot spend a token
until a human picks a model and presses start.

## 10. Modules

**Control plane** (`apps/control-plane/`)

| Path | Role |
|---|---|
| [`lib/decide.ts`](../apps/control-plane/lib/decide.ts) | the decision path: wire schema, gates, drive layer, model layer |
| [`lib/actions.ts`](../apps/control-plane/lib/actions.ts) | dynamic action space, denylist, `safeActCalls`, need-utility scoring |
| [`lib/prompts.ts`](../apps/control-plane/lib/prompts.ts) | the layered prompt |
| [`lib/recent-life.ts`](../apps/control-plane/lib/recent-life.ts) | the 24-event continuity window |
| [`lib/agent.ts`](../apps/control-plane/lib/agent.ts) | the parked turn and its resume |
| [`lib/llm.ts`](../apps/control-plane/lib/llm.ts) | Vercel AI SDK → OpenRouter; usage, cost, served model |
| [`lib/auth.ts`](../apps/control-plane/lib/auth.ts) | API-key tenancy, ownership claim, provider credentials |
| [`lib/better-auth.ts`](../apps/control-plane/lib/better-auth.ts) | human sessions + the `@better-auth/api-key` plugin |
| [`lib/control.ts`](../apps/control-plane/lib/control.ts) | Sim registration, configuration, start/stop |
| [`lib/recording/`](../apps/control-plane/lib/recording) | [`trace.ts`](../apps/control-plane/lib/recording/trace.ts) per-decision, [`writer.ts`](../apps/control-plane/lib/recording/writer.ts) queue, [`sink.ts`](../apps/control-plane/lib/recording/sink.ts) batched Postgres |
| [`lib/runtime.ts`](../apps/control-plane/lib/runtime.ts) | the shared recorder and `TraceIndex` |
| [`app/api/v1/`](../apps/control-plane/app/api/v1) | the mod-facing endpoints — deliberately thin |
| `app/(control)/` | the browser UI — `/sims` and `/settings` |

**Database** (`packages/db/`)

| Path | Role |
|---|---|
| [`schema.ts`](../packages/db/schema.ts) | canonical `sim.*` + `research.*` |
| [`auth-schema.ts`](../packages/db/auth-schema.ts) | `auth.*`, kept away from the Arena role |
| [`ledger.ts`](../packages/db/ledger.ts) | dedupe, lease, counters, spend — hand-written SQL |
| [`client.ts`](../packages/db/client.ts) | the one pool |
| `drizzle/` | generated migrations |

**Mod** (`sims4_ai_mod/ai_sim_mod/`)

| Path | Role |
|---|---|
| [`main.py`](../sims4_ai_mod/ai_sim_mod/main.py) | cheat commands, Sim/scope providers |
| [`event_hooks.py`](../sims4_ai_mod/ai_sim_mod/event_hooks.py) | the AOP world hook → `POST /v1/events`, per-Sim debounce |
| [`available_actions.py`](../sims4_ai_mod/ai_sim_mod/available_actions.py) | `describe()`, live enumeration, execution |
| [`lifecycle.py`](../sims4_ai_mod/ai_sim_mod/lifecycle.py) | zone spin-up/teardown wiring |
| [`heartbeat.py`](../sims4_ai_mod/ai_sim_mod/heartbeat.py) | low-frequency liveness backstop |
| [`game_thread.py`](../sims4_ai_mod/ai_sim_mod/game_thread.py) | marshals work onto the sim thread |
| [`injector.py`](../sims4_ai_mod/ai_sim_mod/injector.py) | the function injector used to wrap EA methods |
| [`sim_context.py`](../sims4_ai_mod/ai_sim_mod/sim_context.py) | the state snapshot sent with every event |
| [`tool_executor.py`](../sims4_ai_mod/ai_sim_mod/tool_executor.py) | dispatches `act` |
| [`http_client.py`](../sims4_ai_mod/ai_sim_mod/http_client.py) | stdlib HTTP, `X-API-Key` |
| [`player_id.py`](../sims4_ai_mod/ai_sim_mod/player_id.py) | stable opaque `player_id` |
| [`chat_ui.py`](../sims4_ai_mod/ai_sim_mod/chat_ui.py) | in-game notifications |

Enumeration and execution touch EA's interaction structures, which are not thread-safe, so both run
on the sim thread via `game_thread`. Actions are pushed with
`SOURCE_SCRIPT_WITH_USER_INTENT` at `Priority.High`, which arms the engine's
post-user-interaction autonomy delay — otherwise the game's own autonomy fills the gaps between our
decisions and the record cannot tell the two apart.

## 11. Cheat commands

`ai.chat` · `ai.status` · `ai.help`

`ai.chat` is an **intrusive thought**, not a command — the Sim may ignore it. Starting and stopping a
Sim lives in the control plane, not in the console.

## 12. HTTP API

| Endpoint | Purpose |
|---|---|
| `GET /v1/health` | liveness, the **only** unauthenticated endpoint |
| `POST /v1/household` | roster sync — registers every Sim in the household |
| `POST /v1/events` | the autonomy path |
| `POST /v1/tools/result` | the tool round-trip, and the agent resume |
| `POST /v1/chat` | `ai.chat`, through the same gates and the same safety denylist |
| `GET /v1/status` | what `ai.status` prints in-game; scoped by `?player_id=&sim_id=` |

Everything except `/v1/health` requires `X-API-Key`. The browser UI uses a separate, session-
authenticated surface under `/api/control/*` (`sims`, `settings`, `keys`).

Registration is deliberately split from the event path: events only fire for Sims the game will let
us act for, so registering there meant an unselected Sim never appeared in the control plane, could
never be enabled, and therefore never fired an event.
