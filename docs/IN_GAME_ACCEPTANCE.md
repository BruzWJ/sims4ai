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

### 5. Dynamic affordance surfaces

For Off-camera Sim, capture one valid affordance from each source below in the fresh menu. Where a
safe affordance can be selected without damaging the save, execute it and retain its dispatch/result.

- Phone/panel affordance.
- Inventory affordance tied to an item actually owned by Off-camera Sim.
- Component-provided affordance from a live object or Sim component.

The captured menu entry must include its label, target identity, action ID/hash, and source. A fixed
allowlist, selected-Sim lookup, or nearby-object-only result fails the run.

## Evidence queries

Adapt the identifiers from the evidence file; do not omit tenant/player/Sim scoping.

```sql
SELECT id, event_id, dispatch_id, source, caused_by, action_label, abs_ticks, ts
FROM sim.decision_log
WHERE scope = '<player-id>' || chr(31) || '<sim-id>'
ORDER BY id;

SELECT e.event_id, e.type, d.outcome, t.dispatch_id, t.phase, t.status,
       l.model, l.prompt_tokens, l.completion_tokens, l.total_tokens, l.cost_usd
FROM research.game_event e
JOIN research.sim s ON s.sim_uid = e.sim_uid
LEFT JOIN research.decision d ON d.event_uid = e.event_uid
LEFT JOIN research.tool_call t ON t.decision_uid = d.decision_uid
LEFT JOIN research.llm_call l ON l.decision_uid = d.decision_uid
WHERE s.player_id = '<player-id>' AND s.sim_id = '<sim-id>'
ORDER BY e.ts, t.revision;
```

## Pass condition

The evidence template must identify the exact target build and source artifact, contain all required
screenshots/log excerpts/SQL output, and have no unchecked required observation. Record any failure
as a failed acceptance artifact; do not silently rerun until only the passing attempt remains.
