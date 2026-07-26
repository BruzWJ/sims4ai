# Sims4AI target-build acceptance

This is the release gate for behavior that deterministic tests and `bun run smoke` cannot execute
inside The Sims 4. Run it on the exact PC/Mac build being declared supported and commit a completed
copy of [`acceptance/TEMPLATE.md`](acceptance/TEMPLATE.md) with its evidence. Never record the game
build as “latest”: copy the full version from `GameVersion.txt`.

The acceptance is incomplete until every required observation has evidence from that named build.
Automated tests remain necessary, but they cannot substitute for this run.

## Prepare the run

1. Build `Sims4AI.ts4script` from the source commit under test. Record the source commit and the
   artifact SHA-256 before installing it.
2. Record the game version, platform, date, save name, and the two household Sim IDs. Call them
   **Camera Sim** and **Off-camera Sim** in the evidence, but retain their numeric IDs.
3. Enable both Sims in `/sims`, using the same configured model unless the change under test is
   specifically model-dependent. Keep the camera and selection on Camera Sim throughout the
   off-camera portion.
4. Start server logging and retain the relevant mod log. Open Drizzle/`psql` so event IDs,
   dispatch UUIDs, causal links, prompt menus, and result receipts can be queried after each step.
5. Run `ai.status` and capture healthy `player_identity`, `world_hook`, `state_bus`, and heartbeat
   components for the current zone generation. A missing hook or event-bus member fails the run.

## Required observations

### 1. Off-camera identity and execution

- Without selecting or moving the camera to Off-camera Sim, wait for or induce an admitted event
  for that Sim.
- Capture the wire event scope, server decision row, dispatch UUID, and game log naming the action
  target. All four must name Off-camera Sim; Camera Sim must not receive or execute that dispatch.
- Capture the visible off-camera world effect or a log/state transition proving the action ran.

### 2. Busy result is a bare durable acknowledgment

- Dispatch an action that stays busy long enough to report its initial result before naturally
  finishing.
- Capture the `/tools/result` envelope and settlement receipt. The acknowledged response must
  contain no next tool calls and must not start a resumed model generation while the body is busy.
- Capture the coordinator/log entry retaining the dispatch until its durable receipt is accepted.

### 3. A busy external-event reaction preempts with the server-owned disposition

- Start a long-running Sims4AI action and retain its dispatch UUID. While it is running at
  `Priority.High`, induce an admitted external event for that same Sim and capture an event envelope
  with `sim_context.is_idle = false`.
- Have the model choose an action. Capture the exact server dispatch with `preempt: true`, then the
  mod execution evidence showing `SOURCE_SCRIPT_WITH_USER_INTENT`, `QueueInsertStrategy.NEXT`, push
  priority `Critical`, and run priority `High`.
- Show that the running `High` interaction was displaced and the reaction began. The interrupted
  action must emit no natural-finish `queue_idle` or finished-life observation.
- Induce another admitted busy-event reaction and show that its `Critical` push can displace the
  currently running `High` reaction. An idle or ordinary dispatch marked `preempt: true`, or a busy
  dispatch pushed at ordinary `High`, fails the run.

### 4. Natural finish drains once and resumes immediately

- Let that action finish naturally; do not cancel or preempt it.
- Capture exactly one `queue_idle` event whose `caused_by` equals the original dispatch UUID. Show
  that both the running interaction and queued interaction count were empty before emission.
- Capture the immediately resumed generation and its fresh action menu. It must not wait for the
  90-second heartbeat, and its new dispatch (if any) must have a different UUID.
- Repeat with cancellation/preemption and show that it emits no finishing `queue_idle` or “you
  finished” observation.

### 5. The queued interaction resolves on the target build

The mod reads the queued interaction through one resolver, `queued_actions._pushed_interaction`,
which uses EA's own accessor: `EnqueueResult.interaction`. That shape is **verified against the
shipped `event_testing.results` bytecode** — `EnqueueResult(test_result, execute_result)` exposes
`interaction` as a property delegating to `execute_result.interaction` — so this observation is no
longer resolving an unknown. It confirms the accessor answers on a live build and that the capability
path settles honestly.

- Dispatch one life action (any `life` menu entry) and one `set_aspiration`. Both take the queued
  capability path, so both fail loudly if the resolver cannot find the interaction.
- Capture each `/tools/result` status. Each must be the operation's own outcome (`acted`, or `gone`
  /`failed` for a genuine game reason). A result of `failed` with error
  `unobserved capability interaction could not be removed`, `unbound capability interaction could not
  be removed`, or `capability interaction has no completion boundary` fails the run: it means the
  interaction was not resolved.
- Capture the mod log or game state proving the mutation actually happened, and confirm it agrees
  with the reported status. A committed mutation reported as `failed` fails the run.
- Capture the same evidence for one native dynamic affordance, whose finish callback must produce the
  `queue_idle` event of observation 4. A dispatch reporting `queued interaction has no completion
  boundary` fails the run.

### 6. Dynamic affordance surfaces

For Off-camera Sim, capture one valid affordance from each source below in the fresh menu. Where a
safe affordance can be selected without damaging the save, execute it and retain its dispatch/result.

- Phone/panel affordance.
- Inventory affordance tied to an item actually owned by Off-camera Sim.
- Component-provided affordance from a live object or Sim component.

The captured menu entry must include its label, target identity, action ID/hash, and source. A fixed
allowlist, selected-Sim lookup, or nearby-object-only result fails the run.

### 7. A recipe picker is answered without a window

"Cook…" runs the interaction and opens a picker window; the mod reads its rows instead and never
lets the window appear. This observation proves that on the target build.

- Direct the Sim to a stove or fridge and let the agent pick the cooking entry. Capture the
  `/tools/result` for that pick: its status must be `opened`, and the returned menu must list
  READABLE recipe names (not `Choice 1`, not a raw class name).
- **No window may appear on screen at any point**, and the game clock must not pause by itself.
  A modal that appears — even briefly — fails the run.
- Let the agent pick one recipe. That dispatch must settle `acted`, the Sim must actually start
  cooking that exact dish, and exactly one `queue_idle` must arrive when the cooking finishes,
  naming the row's dispatch.
- Confirm the record tells the truth: the `opened` hop must carry no completed action, and the
  row's decision must name the dish the Sim really cooked.
- Repeat once with an unaffordable or unavailable dish visible in the game's own window: it must
  NOT appear in the menu the agent was offered.

Picker dispatch UUID / status:  
Row dispatch UUID / status / dish:  
`queue_idle` event ID:  
Screenshots/log/SQL evidence:

## Evidence queries

Adapt the identifiers from the evidence file; do not omit tenant/player/Sim scoping.

A Sim is `(player_id, sim_id)`: scope every query by both columns, on the table you are reading. The
dispatch and its reported result are two columns on the same timeline row — `decision.dispatch_id`
and `decision.status` — so there is no tool-call table to join; the join to it is gone from the
second query below because the relation it read no longer exists.

```sql
SELECT id, run_id, event_id, dispatch_id, outcome, caused_by,
       action_id, action_label, status, error, abs_ticks, sim_day, sim_hour, ts
FROM decision
WHERE player_id = '<player-id>' AND sim_id = '<sim-id>'
ORDER BY id;

SELECT e.id AS game_event_id, e.event_id, e.type, e.dedupe_key,
       d.id AS decision_id, d.outcome, d.dispatch_id, d.status, d.error,
       l.requested_model, l.served_model,
       l.prompt_tokens, l.completion_tokens, l.total_tokens, l.cost_usd
FROM game_event e
LEFT JOIN decision d ON d.event_id = e.id
LEFT JOIN llm_call l ON l.decision_id = d.id
WHERE e.player_id = '<player-id>' AND e.sim_id = '<sim-id>'
ORDER BY e.id, d.id, l.started_at;
```

`decision.event_id` is `game_event.id`, not the mod's own `event_id` string — a retry reuses that
string, so only the row id identifies the admitted event. Both queries return the whole life; pin one
recorded run with `AND run_id = '<run-id>'` in the first and `AND e.run_id = '<run-id>'` in the
second, where the bare name is ambiguous. The verbatim reply the model gave is on the same
`llm_call` row (`response_text`, `reasoning_text`), and the action space the Sim was offered is
`game_event.action_menu` — select them explicitly when an observation needs them.

## Pass condition

The evidence template must identify the exact target build and source artifact, contain all required
screenshots/log excerpts/SQL output, and have no unchecked required observation. Record any failure
as a failed acceptance artifact; do not silently rerun until only the passing attempt remains.
