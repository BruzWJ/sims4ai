# Sims4AI in-game mod

This directory contains the thin Python 3.7 component that runs inside The Sims 4. It perceives
the live world, sends events and exact action menus to the Sims4AI control plane, and executes the
one action the control plane selects. It does not call a model, hold credentials for a provider,
rank actions, or own memory.

For complete installation instructions on Linux, macOS, native Windows, and WSL2, use
[`docs/SETUP.md`](../docs/SETUP.md). The control plane owns accounts, OpenRouter configuration,
model selection, budgets, research recording, durable memory, and soul reflection.

## What the mod does

- Observes nearby interactions and salient game events.
- Builds live Sim context: visible motives, mood, relationships, career, aspiration, location, and
  other game-authored state.
- Enumerates exact actions from the game's `potential_interactions(context)` surfaces, plus the
  always-available phone, inventory, map navigation, and life-management panels.
- Sends household rosters and events to the local control plane over HTTP using only the standard
  library available in the game's Python sandbox.
- Pushes a selected affordance as a user-intent interaction and reports its result.

Every enabled Sim in the active household is driven independently, whether selected or not.
Selection only scopes interactive console commands.

## Commands

Open the cheat console with Ctrl+Shift+C:

| Command | Meaning |
|---|---|
| `ai.chat <thought>` | Give the selected Sim an intrusive thought. It may act on it or let it pass; this is not an order. |
| `ai.status` | Show server, account, selected-Sim, menu, and mod-health diagnostics. |
| `ai.help` | Show the command summary. |

The agent is framed as a person living its own life. It is not told about a simulation or a player.

## Build and install

The game loads Python 3.7 bytecode, so the archive must be built with an exact Python 3.7
interpreter:

```bash
PYTHON37=/absolute/path/to/python3.7 bun run mod:build
```

This creates `Sims4AI.ts4script`. The canonical root `bun run build` rebuilds it and explicitly
supplies that exact artifact to the production control-plane build. A control-plane production
build without an explicit artifact is rejected. Manual copy locations and platform-specific
details are in [`docs/SETUP.md`](../docs/SETUP.md).

After replacing the archive, fully quit and restart The Sims 4. Script mods attach only at game
launch.

## State ownership

The mod deliberately holds no decision history. Authored recent life is durably rebuilt from the
server's decision journal, older periods and life stages are compressed into server-owned memory,
and the Sim periodically revises its agent-only soul. Aspirations remain game-native state: when a
Sim chooses one, the mod applies it through the game's aspiration system so progress remains real.

Provider credentials and behavior settings never belong in this package. Configure them in the
control plane described by [`docs/SETUP.md`](../docs/SETUP.md).

## Source layout

| Path | Role |
|---|---|
| `build.py` | Compile Python 3.7 bytecode and package `Sims4AI.ts4script`. |
| `ai_sim_mod/main.py` | The three console commands and selected-Sim helpers. |
| `ai_sim_mod/event_hooks.py` | Interaction observation, event upload, and causal idle wakeups. |
| `ai_sim_mod/game_events.py` | Dynamic game-event bus subscriptions. |
| `ai_sim_mod/available_actions.py` | Exact action enumeration, description, caching, and execution. |
| `ai_sim_mod/sim_context.py` | Live game-authored perception. |
| `ai_sim_mod/tool_executor.py` | Tool dispatch on the simulation thread. |
| `ai_sim_mod/lifecycle.py` | Zone-scoped installation and health. |
| `ai_sim_mod/http_client.py` | Standard-library HTTP transport to the control plane. |
