# Sims4AI Autonomy — Status & Known Limitations

What is built, what is deliberately not, and where the sharp edges are. For how the system is
put together see [`ARCHITECTURE.md`](ARCHITECTURE.md); to install and run see
[`SETUP.md`](SETUP.md). The verified Sims 4 engine API reference is
[`AUTONOMY-api-verified.md`](AUTONOMY-api-verified.md).

A Sim is inert until you enable it from **Sims** in the control plane. `status` moves
`unconfigured → paused ⇄ enabled`, and only `enabled` produces decisions.

There is no `mode`. There was exactly one — `autonomous` — hardcoded on the server and echoed by
the mod, so it was a constant dressed as configuration. A Sim is either being lived or it is not.

A **paused** Sim is fully yours: play it exactly as you would with the mod absent. The server
refuses its events above the recorder, so nothing is stored and nothing is processed.

## What ships

| Area | Where | State |
|---|---|---|
| Event spine | `POST /v1/events` → [`lib/decide.ts`](../apps/control-plane/lib/decide.ts) | ✅ |
| Deterministic drive layer | [`lib/actions.ts`](../apps/control-plane/lib/actions.ts) | ✅ |
| Dynamic action space | mod [`available_actions.py`](../sims4_ai_mod/ai_sim_mod/available_actions.py) + `lib/actions.ts` | ✅ |
| Game-thread-safe execution | mod `game_thread.py`, `injector.py` | ✅ |
| Two-speed routing (drive vs. model) | `lib/decide.ts` | ✅ |
| Recent life (24-event window) | [`lib/recent-life.ts`](../apps/control-plane/lib/recent-life.ts) | ✅ |
| Layered prompt | [`lib/prompts.ts`](../apps/control-plane/lib/prompts.ts) | ✅ |
| Mod event layer | `event_hooks.py`, `heartbeat.py`, `lifecycle.py` | ✅ |
| PostgreSQL storage | [`packages/db/schema.ts`](../packages/db/schema.ts) — schemas `sim` and `research` | ✅ |
| Research recording | [`lib/recording/`](../apps/control-plane/lib/recording) → schema `research` | ✅ |
| Accounts, per-user scoping, API keys | `lib/better-auth.ts`, `lib/auth.ts` | ✅ |
| Safety | affordance denylist + `safeActCalls` in `lib/actions.ts` | ✅ |

**Tests:** `bun run test` (server), `bun run mod:test` (the in-game mod).

## How a life runs

1. The mod hooks zone lifecycle, social interactions, and a heartbeat alarm, and posts each
   event to `POST /v1/events` with a full `sim_context` and the live action menu. It drives every
   enabled Sim in the household, not just the one on screen — the selected Sim is only the one
   the researcher happens to be watching.
2. The server runs the gates cheapest-first (see ARCHITECTURE). Most events stop here.
3. **Routine** events go to the drive layer: score the live menu by need-utility, pick one,
   dispatch. No model call.
4. **Interesting** events build the layered prompt and call the model, which picks from the
   menu via `act(action_id)`.
5. The mod executes on the sim thread and reports the result to `POST /v1/tools/result`.

Every step is recorded, including the gates that stopped at (2) — the outcome vocabulary is
`DECISION_OUTCOMES` in `packages/db/schema.ts`.

With ONE exception, and it is deliberate: a Sim that is not `enabled` is refused *above* the
recorder, so it produces no run, no session, no event and no decision. Gated outcomes explain a
run's history; a paused Sim is not in a run, and recording it would fill the record with rows
describing a person nobody is studying.

## Known limitations

- **Fast-forward suppresses autonomy.** The gate is `game_speed > 1`, so at speeds 2–3 the
  server returns `noop` (recorded as `fast_forward`) to avoid spending tokens on time the
  player is skipping. Paused (`0`) is not gated here — the game simply isn't generating events.
  Consequence: a simulated lifetime accrues only at normal speed.
- **The engine's own autonomy still runs.** Sims 4's autonomy does not go through
  `push_super_affordance`, so it is not intercepted. Actions the engine chose are not
  distinguishable in the record from actions the model chose. Suppressing it per-Sim is possible
  (`sim.autonomy_settings.set_setting`, see `AUTONOMY-api-verified.md`) but is not wired up, and
  it is a research-validity decision rather than a technical one.
- **`ai.chat` is not a command.** It is an intrusive thought the Sim may ignore, not a way to
  steer the Sim.
- **No memory wipe.** There is no reset — the Sim lives one continuous life.
- **The safety denylist is heuristic.** It matches labels and categories against patterns, so a
  pack or mod using unusual wording could slip an unwanted affordance onto the menu. Report it;
  the fix is a pattern in `lib/actions.ts`.
- **Recent life is a window, not a memory.** 24 events, rebuilt from the tables on every turn and
  never persisted as memory. Anything older is gone — deliberately, since the research question
  is how models cope with forgetting.
- **A third-party mod that disables interactions shrinks the action space silently.** MCCC's
  Automation Scan is the common case: the menu simply arrives shorter, and nothing marks why.

## Configuration

`.env` holds three variables, and none of them are per-Sim:

| Variable | Meaning |
|---|---|
| `NEXT_PUBLIC_APP_URL` | Public origin of the control plane |
| `DATABASE_URL` | PostgreSQL connection string |
| `BETTER_AUTH_SECRET` | Session signing secret — generate with `openssl rand -base64 32` |

**Everything else is per-Sim and lives in the database**, in `sim.config`: `provider`, `model`,
`autonomy`, `maxLlmCallsPerHour`, `minResponseIntervalS`, `budgetUsd`, `params` — all edited from
the control plane UI.

The **soul** and the **goal list** are the exception: the *Sim* writes those, not you. The UI shows
them read-only and the PATCH route refuses them.

- `soul` — prose the Sim wrote about who it has concluded it is. Rewritten about once a sim week by
  the reflection. Never restates traits/aspiration/likes/career, which render live in the sheet.
- `goal` table — life achievements the Sim CHOSE, one row each, at most one new one per reflection.
  A goal is a game aspiration, so completion is verified by the game, not by the model's claim.

Provider credentials are per-user and are saved in **Settings**, into schema `sim` — never into
`research.*`, which a read-only analysis role can read.

## In-game smoke checklist

With a Sim enabled from the control plane:

- [ ] The Sim begins acting on its own within a minute or two of idling.
- [ ] Decisions appear against that Sim with a stated reason for each action.
- [ ] Fast-forwarding stops new autonomous actions; returning to normal speed resumes them.
- [ ] Pausing the Sim in the UI halts it, the Sim reverts to ordinary game behaviour, and
      nothing further is written to the record for it.
- [ ] A second, unselected Sim in the same household is also driven.
- [ ] Taking manual control is not fought. **NOT IMPLEMENTED YET** — there is no player-priority
      lock, and the model's action is pushed at `Priority.High` with `QueueInsertStrategy.NEXT`,
      so it can jump ahead of what you just told the Sim to do. The engine's own equivalent delay
      is `AUTONOMY_DELAY_AFTER_USER_INTERACTION` (25 sim-minutes).
- [ ] After a save reload, no decision describes a future the save undid.
