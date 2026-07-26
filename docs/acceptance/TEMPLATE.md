# Target-build acceptance evidence

Status: **INCOMPLETE**

## Run identity

| Field | Evidence |
|---|---|
| Full game build (`GameVersion.txt`) | |
| Platform | |
| Acceptance date/timezone | |
| Source commit | |
| `Sims4AI.ts4script` SHA-256 | |
| Save / household | |
| Camera Sim name + numeric ID | |
| Off-camera Sim name + numeric ID | |
| Server deployment / configured model | |

## Runtime health

- [ ] `ai.status` screenshot shows healthy player identity, world hook, state bus, and heartbeat.
- [ ] Mod log excerpt records the same current zone generation with no missing event-bus members.

Evidence links or excerpts:

## Off-camera execution

- [ ] Camera remained on Camera Sim for the entire observation.
- [ ] Event scope, decision, dispatch, and game target all name Off-camera Sim.
- [ ] Visible effect or state/log evidence proves Off-camera Sim executed it.

Event ID:  
Dispatch UUID:  
Screenshots/log/SQL evidence:

## Busy acknowledgment and natural queue drain

- [ ] Busy `/tools/result` has a matching durable receipt, no next tool calls, and no resumed call.
- [ ] Exactly one naturally finishing `queue_idle` names the original dispatch in `caused_by`.
- [ ] Queue evidence shows no running or queued interactions before emission.
- [ ] A fresh-menu generation resumes immediately, before heartbeat, with fresh dispatch identity.
- [ ] Cancellation/preemption emits no finishing `queue_idle` or finished-life observation.

Result receipt ID:  
Original dispatch UUID:  
`queue_idle` event ID:  
Resumed decision/dispatch ID:  
Screenshots/log/SQL evidence:

## Busy external-event preemption

- [ ] A retained envelope names the running Sim and has `sim_context.is_idle = false`.
- [ ] The chosen server `act` dispatch has `preempt: true`; an ordinary/idle dispatch has
      `preempt: false`.
- [ ] Mod evidence shows `SOURCE_SCRIPT_WITH_USER_INTENT`, `QueueInsertStrategy.NEXT`, push priority
      `Critical`, and run priority `High` for the busy-event reaction.
- [ ] The previously running `High` interaction was displaced and emitted no natural-finish
      `queue_idle` or finished-life observation.
- [ ] A later admitted busy-event reaction could displace the first reaction because its run
      priority remained `High`.

Running dispatch UUID:  
Busy event ID:  
Reaction dispatch UUID:  
Later reaction dispatch UUID:  
Screenshots/log/SQL evidence:

## Queued interaction resolves

- [ ] One life action and one `set_aspiration` were dispatched (both take the queued capability path).
- [ ] Each `/tools/result` status is the operation's own outcome (`acted`, or `gone`/`failed` for a
      genuine game reason) — **not** `unobserved capability interaction could not be removed`,
      `unbound capability interaction could not be removed`, or `capability interaction has no
      completion boundary`.
- [ ] The actual in-game mutation agrees with the reported status (no mutation reported as failed, no
      failure reported as acted).
- [ ] One native affordance's finish callback produced a `queue_idle` naming its dispatch.

Life action dispatch UUID / status:  
`set_aspiration` dispatch UUID / status:  
Native affordance dispatch UUID:  
Screenshots/log/SQL evidence:

## Recipe picker answered without a window

- [ ] The cooking pick returned `opened` with readable recipe names.
- [ ] No picker window appeared on screen and the clock did not pause by itself.
- [ ] The chosen row settled `acted` and the Sim cooked that exact dish.
- [ ] Exactly one `queue_idle` arrived on completion, naming the row's dispatch.
- [ ] The `opened` hop recorded no completed action; the row's decision names the real dish.
- [ ] A dish the game shows as unavailable was absent from the offered menu.

Picker dispatch UUID / status:  
Row dispatch UUID / status / dish:  
`queue_idle` event ID:  
Screenshots/log/SQL evidence:

## Dynamic affordances

| Source | Label | Target identity | Action ID/hash | Dispatch/result evidence |
|---|---|---|---|---|
| Phone/panel | | | | |
| Inventory item | | | | |
| Live component | | | | |

- [ ] All three affordances were enumerated for Off-camera Sim from live state.
- [ ] At least one safe affordance was executed and its result retained.

## Outcome

- [ ] Every required observation above has evidence from the named build.
- [ ] Server smoke accounting passed for served model, prompt/completion/total tokens, and reported
      decimal cost.

Final status: **PASS / FAIL / INCOMPLETE**  
Reviewer:  
Notes:
