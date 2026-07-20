# Sims4AI Autonomy — Status & Known Limitations

What is built, what is deliberately not, and where the sharp edges are. For how the system is
put together see [`ARCHITECTURE.md`](ARCHITECTURE.md); to install and run see
[`SETUP.md`](SETUP.md). The verified Sims 4 engine API reference is
[`AUTONOMY-api-verified.md`](AUTONOMY-api-verified.md).

A Sim is inert until you start it from **Sims** in the control plane. `status` moves
`unconfigured → ready → running`, and only `running` produces decisions.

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

**Everything else is per-Sim and lives in the database**, edited from the control plane UI, in
`sim.config`: `provider`, `model`, `autonomy`, `maxLlmCallsPerHour`, `minResponseIntervalS`,
`budgetUsd`, `params`, `profile`, `goals`, `routine`.

Provider credentials are per-user and are saved in **Settings**, into schema `sim` — never into
`research.*`, which a read-only analysis role can read.

## In-game smoke checklist

With a Sim started from the control plane:

- [ ] The Sim begins acting on its own within a minute or two of idling.
- [ ] Decisions appear against that Sim with a stated reason for each action.
- [ ] Fast-forwarding stops new autonomous actions; returning to normal speed resumes them.
- [ ] Stopping the Sim in the UI halts autonomy and the Sim reverts to normal game behaviour.
- [ ] A second, unselected Sim in the same household is also driven.
- [ ] Taking manual control is never fought — autonomy defers for a short window after any
      player-initiated interaction.
- [ ] After a save reload, no decision describes a future the save undid.
