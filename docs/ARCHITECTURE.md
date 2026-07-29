# Sims4AI — Architecture

**The correct design — how Sims4AI is meant to work, and the source of truth for it.** This is the
target the system is built toward, not a report of the current code; where the code lags the design,
this document wins and the code is what changes. The file references show *where* each piece lives,
not that it is finished. Sims4AI is a research platform: different LLMs are each given a Sim and left
to live it, and every event, decision, token and cost is recorded so the models can be compared on
something closer to real-life problem solving than a benchmark question.

The Sims 4 is the substrate. **The agent is never told that** — no game, no simulation, no player
appears anywhere in the prompt.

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
connection to the game. That single fact shapes the agent loop: an
action is dispatched on the response to the mod's own request and its outcome arrives on a *later*
request, so any turn that acts is necessarily split in two.

The mod calls `/v1/...` with no `/api` prefix. The mod and control plane are one fresh-project
release unit with exactly one current wire contract: a breaking wire change updates both sides and
requires rebuilding and reinstalling the mod. There are no old-envelope adapters, field aliases, or
version bridges. Routes live under `app/api/v1/*` and a rewrite in
[`next.config.ts`](../apps/control-plane/next.config.ts) makes them reachable at the path the mod uses.

The same Next app serves the browser UI where a human configures Sims and watches runs.

## 2. The loop

```mermaid
flowchart TD
    GE["game event · or the heartbeat<br/>(the idle keep-alive)"] --> G{gates}
    G -->|"refused / throttled"| X0["no row"]
    G -->|pass| LLM["LLM decision"]
    LLM -->|"act(action_id)"| EX["execute in game<br/>+ finishing callback"]
    LLM -->|"nothing"| N{"a need critical?"}
    LLM -.->|"model unavailable:<br/>budget / rate / provider error"| DR
    N -->|no| TH["record the thought"]
    N -->|yes| DR["survival fallback ·<br/>drive picks a need-satisfying act"]
    DR --> EX
    EX --> OUT["outcome recorded · acted / failed<br/>(response returns at once — no menu while busy)"]
    OUT -->|"Sim idle again —<br/>finished, or never started"| QI["queue_idle(caused_by) · fresh menu"]
    QI -->|"the next decision, only when the Sim is free"| GE
```

**Every event asks the model; the drive layer is a net beneath it, not a fork above it.** There are no
"two speeds". The Sim finishing an action, a mood flipping, a need crossing into discomfort, a social
approach — and the **heartbeat** — all take the one LLM path. The heartbeat is not a cheaper route: it
is the **idle keep-alive**. When the Sim has gone quiet — it finished something and the agent did not
queue a next step — the heartbeat brings the agent back in to choose what to do next, so a life never
just freezes waiting for the world to poke it.

The deterministic **survival fallback** — the need-utility drive layer — runs *after* the model has had
its say, and only in two cases, never as a routing branch off the gate:

- the model chose to **do nothing** *and* a need has crossed **critical** — one of the Sim's visible
  motives (§3) has fallen below the per-Sim critical threshold, on that motive's own scale — so the
  Sim would decline into distress if left alone, and the fallback picks the action that best relieves
  the most-critical need; or
- the model **could not run at all** — the per-Sim budget or call-rate cap was reached, or the provider
  errored — so the fallback stands in rather than letting the Sim freeze.

This is the reverse of an earlier design in which a drive layer answered the high-frequency idle pump
and "produced most of what the Sim did", measuring a hardcoded scorer rather than the model. Now the
model decides everything; the drive layer only keeps the Sim alive in the gaps. `queue_idle` — the Sim
finished an action and is free to choose the next — is the proactive life decision the whole platform
exists to measure.

**The agent is asked to decide exactly when the Sim is free — never mid-action.** This one rule is
what makes a slow action like *clean the dishes* work. When the model acts, the mod dispatches the
interaction and looks at the Sim's queue:

- **Still busy** — the action takes real game-time (cleaning, cooking, sleeping). The response is a
  bare **acknowledgment** — *"you start cleaning the dishes"* — carrying **no menu**, so the agent
  cannot fire a second action into a body that is already occupied. The turn ends. When the action
  finishes and the Sim goes idle, the mod's finishing callback emits `queue_idle` tagged `caused_by`
  the action, and *that* is the next decision: *"you finished cleaning the dishes — what now?"*, with a
  fresh menu.
- **Nothing was dispatched** — the pick opened a sub-menu (§3), completed instantly, or **failed** and
  never started. Nothing occupies the body, so the response carries the next menu and the agent decides
  again straight away — even if an *earlier* action is still running (§3, one contract).

So the agent can neither **act prematurely** (no menu is ever offered while the Sim is busy) nor
**stall** (going idle always re-prompts it; the heartbeat is the backstop if a finish is ever missed).
"Did my action finish?" is answered by the `caused_by` event — the Sim is told what it just completed,
the instant it is free. The response itself always returns immediately; only the *menu* waits for the
Sim, so a turn never blocks on game-time. An acted turn that re-prompts is a second real model call; the half-finished turn is parked in `parked_turn` and
resumed by [`agent.ts`](../apps/control-plane/lib/agent.ts). Continuity across a long action lives in
RECENT LIFE (§5), a compact narrative rebuilt each turn — never a request held open for game-minutes,
nor an ever-growing message thread — which is what keeps the token cost of a whole life bounded.

**The world drives the loop as much as the agent does.** The `queue_idle` chain above is only *one*
source of turns — the agent finishing its own action. A life is not something the agent must keep
poking to stay alive; things happen *to* the Sim, and each is an event that wakes it (§3): a neighbour
says hi (a social the world hook sees), a need crossing into discomfort, the power going out, the house
catching fire. These arrive whether or not the agent is doing anything, and — unlike the agent's own
idle re-prompt — they can arrive **while the Sim is busy**. Such an interrupt hands the agent the
situation *and* the current menu, and the agent chooses: keep doing what it is doing (do nothing, and
the running action carries on) or drop it to react (act, and the server marks that dispatch to push
at `Priority.Critical`, which preempts the running `Priority.High` action, then run at `High` so the
reaction remains interruptible). The model never controls priority. A person mid-chore who smells
smoke stops and runs; the Sim decides the same way.

```mermaid
flowchart TD
    BUSY["Sim busy · running an action"] --> EXT["external event arrives<br/>hi · a need bites · power out · fire"]
    EXT --> WAKE["agent prompted —<br/>the situation + the current menu"]
    WAKE -->|"do nothing"| CONT["the running action carries on"]
    WAKE -->|"act"| PRE["push Critical · run High<br/>preempts the running High action"]
    CONT --> BUSY
```

Routine events are paced so the agent is not asked about six things a second, while a genuinely
**urgent** one — an emergency, being directly addressed — reaches it promptly rather than being paced
away. But there is one state no event can ever cover: **an idle Sim alone in a quiet room, its needs
mid-decay, having chosen to do nothing.** Nothing finished (nothing ran), nobody nearby acted, no need
crossed a threshold — so no event fires, because *"nothing is happening"* is the one thing an event
stream cannot signal. You cannot be told about the absence of activity; only a clock can notice it.
That clock is the **heartbeat** — a periodic re-prompt of a Sim that has gone quiet, so it is never
forgotten. It is the irreducible floor *beneath* the event-driven loop, not a rival to it: the world's
events drive nearly every turn, and the heartbeat exists only for the silence between them. So the loop
turns from three sources — the agent's own finished actions, the world's events, and the heartbeat when
the world is otherwise silent.

**Doing nothing is a real answer, and reacting needs no special path.** The agent may always choose to
do nothing — a person is allowed to just sit — and that choice must genuinely stand: the survival
fallback fires **only when a need is critical**, never merely because the agent declined, because *"the
agent chose to do nothing"* is a decision worth measuring, not one to overwrite with a drive act. So
doing nothing truly idles the Sim — and it still does not stall the loop, because the Sim is woken by
the next thing that happens. If that is a *need*, it keeps decaying until an emotion surfaces (a fresh
bus event) or it crosses critical and the fallback acts — and since a fallback action *also* finishes
and fires its own `queue_idle`, a survival stretch re-paces the loop by itself, needing no heartbeat.
The heartbeat is left with only the case nothing else can reach: **idle Sim, quiet world, nothing
critical** — where the agent declined *and* the fallback rightly declined too, so neither produced an
action and neither produced an event. There it re-asks on its own interval, re-offering the choice
without spamming or forcing one. And when the wake *is* a passive event, **the options to react to it are already
on the menu**, because the menu is a fresh snapshot of the current world: a Sim who just greeted you is
a nearby object, so the menu carries the social options *with that Sim* — chat, joke, be warm, be cool,
or walk away — while the EVENT layer names what happened ("Bella waved at you"). The *specific*
in-conversation reactions are the sub-interaction (mixer) leaves of §3, surfaced the same way. So
reacting to people is not a separate mechanism: the world put a person in front of the Sim, and the
Sim's options toward that person are on the menu like anything else.

### The household — every enabled Sim is its own life

The platform does not drive "the Sim the player selected." It drives **every enabled Sim in the active
household**, each as an independent life. The Sims 4 lets a player control any member of the active
household (up to eight) by *selecting* one at a time — but that selection is only a **camera**: the
engine accepts a user-directed interaction pushed to *any* household member, not just the on-camera
one. So which Sim the player is looking at never decides who is alive.

Each driven Sim is a separate life keyed by `(player_id, sim_id)` (§1, §6 gate 1), with its **own**
model, budget, tempo, reflection intervals (§5), soul, memory, RECENT LIFE, decision log, lease and
parked turn. Two Sims share only the household and the world around them; nothing is co-mingled —
every gate, lease, budget and record is keyed by `(player_id, sim_id)`, the natural key every table
declares a real foreign key against (§7), so N household Sims are simply N independent decision loops, and no code path
treats "the selected Sim" specially.

Enabling is **per Sim, by a human**. On zone load the mod syncs the whole roster (`POST /v1/household`,
§12) so every member appears in the control plane; each stays `unconfigured` and inert until a human
picks its model and starts it (§9). A household can therefore mix freely — Sim A driven by one model,
Sim B by another, Sim C left entirely to the game's own autonomy (a non-enabled Sim is left completely
alone, §6 gate 3).

The mod enumerates, perceives and executes on `driven()` — every enabled household Sim, never the
selected one — and both event sources pace **per Sim** so eight lives never take turns (§3 has the
mechanism). When a decision returns, the mod pushes the chosen affordance onto **that** Sim, whatever
the camera is on. What makes an **off-camera Sim** work at all is that every read and write names the
target Sim **explicitly** — the pie-menu snapshot, the position/proximity read, and the
`push_super_affordance` all take that Sim's own `sim_info`, and **never** the engine's active-Sim
global (`services.active_sim()`); the interaction queue and the `execute_interaction` / event-bus hooks
already fire for every Sim in the zone, selected or not, so perception and execution both hold for a
Sim the player is not looking at. Scope stops at the active household, because that is the only set the
engine lets us direct: Sims outside it are part of the world each driven Sim **perceives** and
interacts with (they appear as social targets on the menu), but they are not themselves driven.

This is also the platform's most distinctive research surface: because each Sim carries its own model
and config (a run is keyed `(sim, model, config)`, §7), a single household can put **different models
in one shared social world** — living together, every interaction between them recorded from both
sides — turning a benchmark of isolated agents into a multi-agent arena.

```mermaid
flowchart TD
    MOD["mod · one install<br/>perceives the whole household"] --> D{"driven() · enabled household Sims"}
    D --> A["Sim A · model α<br/>own budget · memory · soul · lease"]
    D --> B["Sim B · model β<br/>own budget · memory · soul · lease"]
    D --> C["Sim C · not enabled<br/>game autonomy · left alone"]
    A --> LA["its own event → decide → act loop (§2)"]
    B --> LB["its own event → decide → act loop (§2)"]
    LA -. one shared world · they interact · each records its own side .- LB
```

## 3. Everything is dynamic — the actions AND the events

There is **no fixed tool catalog and no catalogue of event types**. Both the menu and the event
stream are read live from the game's own vocabulary, so a new pack or another person's mod works with
no server change.

**The event stream is the game's whole vocabulary, minus what another owner already carries.**
The state-event bus subscribes by **enumerating `TestEvent` at runtime** — never a curated list, so
a pack that adds an event needs no change here. Exactly three families are refused, each for a
structural reason that stays true for members nobody has seen: `Interaction*` (the world hook
already fires for those, and re-registering would double every act), `UI*` (the operator's own
screen, which a Sim cannot perceive), and bus machinery. There is no "required" member and so
nothing can be missing from one: what a build does not emit is a fact about the build.

**A choice the game opens on its own is an event too.** Some turning points are not interactions —
the game decides something happened and puts a window up with two or three ways it could go.
Those are captured at `UiDialogService.dialog_show`, the single funnel every dialog in the game
passes through, and the window's own responses become what the Sim may answer with. The window's own choices become menu entries, and **only** those: walking away is not one of them,
because doing nothing is already how a Sim declines anything, and a "Leave it" entry would be a
second way to say the one thing a turn can already say — while reading as a decision it made
rather than one it didn't. A turn that ends with no act releases the window instead, by sending the
same `DIALOG_RESPONSE_CANCEL` the close button sends, so every family's own handler sees exactly
what a person walking away would give it.

**Whether walking away is possible at all is read from the window** (`DISABLE_CLOSE_BUTTON`), never
assumed per family: a cooking or shopping picker can be abandoned, a story beat that demands a
decision cannot. Declining one that cannot be abandoned leaves it standing to be asked again —
cancelling it anyway would decide something on the Sim's behalf. A window whose responses cannot be
read is **left standing for the human** rather than guessed at. All of this matters more than it
looks: a modal pauses the game clock, so an unanswered window stops the Sim living.

Every response source is read, because there are three and the multi-choice path uses only one of
them: `UiDialog._get_responses_gen` yields its tuned responses, then whatever `set_responses()`
wrote, then the ok/cancel buttons — and `responses` is the tuple of all three. The engine's
`DIALOG_RESPONSE_NO_RESPONSE` marker is excluded, exactly as the engine's own `has_responses` does,
since a button that answers nothing must not appear as a decision.

**The action space is what the Sim can do right now.** For each object **nearest the Sim first**, the
mod reads the *full pie menu* via `obj.potential_interactions(context)` — the exact call EA's own pie
menu makes, so component-, provided- and inventory-affordances (a stereo's "Listen", a crafting
station's "Resume") that live nowhere in `_super_affordances` are no longer invisible. On top of these
nearby options come the **always-available tools** the Sim carries regardless of the room (see below).
Everything is tested against the Sim with `sim.test_super_affordance`
([`available_actions.py`](../sims4_ai_mod/ai_sim_mod/available_actions.py)); the AI chooses with a
single tool — `act(action_id, label, reason)` — whose enum *is* the current menu (by the short
per-menu reference each line carries, §9), so it can only pick what the game offers right now. `available_actions_health` reports `partial` with an exact reason when the *nearby*
scan hits its cap, so "nearest, not everything" is never mistaken for "all there is".

### Always-available tools

Beyond what is within reach, the Sim carries a set of tools **everywhere** — the same surface a human
reaches through the smartphone, the personal inventory, and the on-screen life panels. These sit on the
menu regardless of the room, so the agent can always call a friend, use what's in its pockets, cross
the house, or plan its week — never reduced to groping at whatever happens to be nearest:

- the **phone** — the whole smartphone menu (`sim.potential_phone_interactions`): message or call
  anyone it knows; **travel** to another lot or on vacation; manage **work** (go in early, call in sick,
  quit, job-hunt); order **services** (food delivery, a maid, a repair tech, adopt a pet); and **shop /
  entertain** (buy books or seeds, browse the web, play a phone game). Offered *first* so a cluttered
  room can never crowd it out.
- the **inventory** — the items the Sim carries and their affordances: use them (read a book, plant a
  seed, drink a potion) or sell any of them for Simoleons. Always in its pocket, so always on the menu.
- the **map** — the Sim always knows *where it is* and *how the place is laid out*, and can **go
  anywhere** in it: another room, an area, or a distant object, not only what is at arm's length (§4).
- the **life-management panels** — the choices about the *shape* of a life rather than the room it is
  in: spend **aspiration** reward points (claim a reward, buy a reward trait), run a **club** (start a
  gathering, set perks — when it belongs to one), and the **calendar** (schedule a party or wedding).

The first three are the game's own affordances — the phone's menu, the inventory items' interactions,
and navigation targets — enumerated dynamically like everything else, never a hardcoded verb list. Each
also carries **perception** into the prompt (§4): what the Sim is holding, where it is and the layout
(WHERE YOU ARE), its aspiration and how far along it is (WHO YOU ARE), and what's coming up — the
calendar and weather (RIGHT NOW). So the agent always knows the state these tools act on.

`describe()` is **THE single shared derivation**, used for both halves of the loop: `snapshot()`
calls it for every affordance the Sim *could* invoke → the action menu; the world hook calls it for
every affordance any Sim *does* invoke nearby → the event type and payload. So "what the agent can
do" and "what it notices happening" are one vocabulary from one piece of code; two derivations would
drift silently. An interaction from an unknown pack names itself correctly the first time it occurs.

**Two dynamic event sources, no catalogue in either.** They are not redundant: they capture two
structurally different kinds of "something happened" — **an *act*** (someone or something *did*
something) and **a *change*** (a value or flag transitioned, with *no* act). One hook cannot see both,
because in the engine they are different things.

1. **Acts — the world hook** ([`event_hooks.py`](../sims4_ai_mod/ai_sim_mod/event_hooks.py)). Hooked on
   `AffordanceObjectPair.execute_interaction`, so it fires whenever an affordance *runs* — a Sim greets
   you, a dog barks, a baby cries, someone flees a fire. (Hooked there, not on `Sim.push_super_affordance`,
   because the engine's own autonomy bypasses the latter — the mod would otherwise see only what it and
   the player pushed and perceive silence in a busy room.) The type is derived from the affordance via
   `describe()`; the hook carries `is_autonomous`, which lets the record separate an act the model chose
   from one the engine chose while it was thinking.

2. **Changes — the game event bus** ([`game_events.py`](../sims4_ai_mod/ai_sim_mod/game_events.py)). A
   life is more than acts: a need crosses a threshold, a mood flips, a buff lands, a skill levels, a
   relationship shifts, the weather turns, a fire *ignites*. **None of these is an act** — nobody runs an
   interaction when hunger ticks from 21 to 19; the value just crosses a line as time passes, so there is
   no `execute_interaction` for the world hook to catch. The game signals these through its own event
   manager, and so do we: `game_events` subscribes to `services.get_event_manager()` for a salience
   allow-set of `TestEvent` members and forwards each as an ordinary event whose type is the game's own
   enum name, mechanically snake-cased (`MoodChange → mood_change`) — dynamic, no hand-maintained map. A
   need threshold in particular reaches the bus as the **moodlet the game applies for it** (a `BuffBegan`)
   — exactly how the game itself surfaces a need, no hardcoded poll. So "you got hungry" is one change
   among dozens the game already fires.

**Needs are both perceived continuously and wake the agent as they escalate.** An earlier design polled
a frozen six-need list (`NEED_NAMES`) and emitted a synthetic `need_low` — exactly the hardcoded
catalogue the dynamic design forbids. It is gone, and needs surface the way the game itself surfaces
them, at two levels:

- **Continuously, in RIGHT NOW.** Every prompt shows the current level of **every visible motive the
  game tracks for this Sim** (base six plus vampire thirst, werewolf fury, pet needs, any pack motive),
  read dynamically, never a curated six. So whenever the agent is deciding anything, it can already see
  a need slipping — it is never blind to a level between thresholds.
- **As events, at each escalation.** As a need decays the game applies **escalating distress
  moodlets** — *getting hungry → hungry → starving* — and each is a buff event on the bus. So a need
  triggers a wake at every meaningful step, not only when the aggregate mood finally flips; a genuinely
  urgent one (about to wet itself, starving) escalates fast and reaches the agent promptly.

So there is no dedicated need trigger and no threshold to hardcode: the agent sees needs at all times
and is woken as they worsen, all through the game's own vocabulary.

**Driving is selection-independent** (the household design is §2). `driven()` returns every Sim this
install may live, not the one the player selected — selection is a camera, not a life-support switch. Both event sources filter to
driven Sims and share the per-`(sim_id, event_type)` debounce plus a per-Sim floor, so a household
never takes turns and a party's thousands of pushes cannot flood the model. The action snapshot is
cached **per Sim** — one Sim's menu (and its phone) must never be served to another.

The rest of this — turning that live menu into gameplay — is split across the two processes along a
strict boundary: **the mod perceives and executes inside the game; the control plane decides and
records; neither reaches across** (§1). The same live menu crosses that boundary in both directions.

### In the game — the mod offers and executes

The mod is the only thing that touches the game, and it does exactly three jobs, all on the sim
thread, holding **no decision logic and no memory of its own**:

- **Perceive.** The world hook and the game-event bus (§3) turn everything happening around the Sim
  into events; each event ships with `available_actions` — the live menu the server will choose from.
- **Offer.** For each event it takes a `snapshot`: the full pie menu of the *nearest* objects
  (`potential_interactions`), plus the always-available **phone** (`potential_phone_interactions`) and
  **map** (where the Sim is, the layout of the place, and the places it can go), each validity-tested
  against the Sim, nearest-first, with cap or scan failures reported by
  `available_actions_health`. It does **not** rank or filter for
  safety — that is the server's call — it only reports what the game affords.
- **Execute.** When the server's decision returns as `act(action_id)`, the mod resolves the id to its
  `(affordance, target)` and pushes it (`push_super_affordance`, as *user-directed* so it preempts the
  game's own autonomy), and registers a finishing callback so that when the interaction completes it
  emits `queue_idle(caused_by)` — the consequence, as a fresh event.

```mermaid
flowchart TD
    P["perceive · world hook · event bus · heartbeat"] --> SNAP["snapshot the live menu<br/>nearest pie menus + phone"]
    SNAP --> EV["POST /v1/events { available_actions }"]
    EV -. server decides .-> ACT["act(action_id) arrives<br/>on the response / resume"]
    ACT --> PUSH["resolve id → push_super_affordance<br/>+ finishing callback"]
    PUSH --> RESU["POST /v1/tools/result { outcome }"]
    PUSH --> FIN["interaction finishes"]
    FIN --> QI["emit queue_idle(caused_by)"]
    QI --> P
```

### On the server — the control plane decides

The control plane never contacts the game; every exchange is started by the mod. For each event it:

1. **Gates** (§6) — ownership, not-running, tempo, dedupe. Every event that passes goes to the model;
   there is no fast lane.
2. **Ranks and guards the menu** — orders the mod's raw list by need-utility and withholds the
   dangerous/debug/cheat affordances (`isBlocked`, §9); the survivors become the `act` tool's enum.
3. **Builds the layered prompt** (§4) and asks the model to pick one action or nothing.
4. **Falls back to survival only if needed** — if the model chose nothing *and* a need is critical, or
   the model could not run (budget/rate/error), the deterministic drive layer picks a need-satisfying
   act (§2). Never before the model has decided.
5. **Parks and resumes** (§2) — an act is dispatched on the response, its outcome reported on a later
   request, and the parked turn resumed so the model sees what happened.
6. **Records** every outcome the Sim lived through (§7–§8).

`safeActCalls` is the final gate: it drops any reference the model named that was not on the menu it
was given, refuses one whose echoed label belongs to a different line, and caps the turn to one
action (§9).

```mermaid
flowchart TD
    IN["POST /v1/events · or the heartbeat"] --> GATE{"gates (§6)"}
    GATE -->|"refused / not-running / throttled"| REC0[("no row — never seen")]
    GATE -->|pass| RANK["rank + safety denylist → act tool"]
    RANK --> PR["build layered prompt (§4)"]
    PR --> MOD["model: act(action_id) | nothing"]
    MOD -->|act| DISP["dispatch on the response · park the turn"]
    MOD -->|"nothing, but a need is critical"| DRV["survival fallback · need-utility pick"]
    MOD -.->|"model unavailable (budget / rate / error)"| DRV
    MOD -->|"nothing"| REC1[("record the thought")]
    DRV --> DISP
    DISP --> RSM["/v1/tools/result → resume → record"]
```

### One contract — one rule: a menu comes back when the pick left the Sim free to choose

There is no separate "chained sub-menu" path and "finished, now idle" path. Every agent action is one
tool call, and the answer obeys a single rule: **the response carries the next menu if and only if the
pick left the Sim free to *choose* again — which is true whenever nothing was dispatched, or the Sim is
idle.** Only a **dispatched interaction occupies the body**; a pick that started nothing costs the Sim
no time and leaves it as free to choose as it was a moment earlier.

An earlier version of this rule said "if and only if the Sim is *idle* after the action", justified by
"picking the parent runs nothing, *so the Sim stays idle*". That premise is false whenever the Sim was
**already busy** — and §2 explicitly sanctions acting while busy. Under the old rule a social parent
picked in reaction to a passing neighbour had its leaves built and then thrown away, so the reaction
could never complete. Keying on *what the pick dispatched* rather than on the body's state fixes it
without a second path.

That one rule covers every case:

- **A sub-menu opens** (Cook ▶ recipe, Socialize ▶ Compliment). Picking the parent dispatches
  *nothing*, so the leaves come straight back as the pick's **result** (`available_actions:
  [grilled cheese, salad, …]`) and the agent picks again at once — **whether or not the body is busy**
  with an earlier action. The leaf is then the act, and if the body *was* busy it preempts (§10).
- **The pick was instant, or failed / never started.** Nothing occupies the body, so the next menu
  comes back the same way, with the outcome recorded so RECENT LIFE (§5) shows a `[failed]`.
- **A picker opens** (Cook ▶ *which recipe*, Hire ▶ *which service*). Some choices are not a pie
  sub-menu at all: the engine runs the interaction and puts a **window** on screen expecting a row
  to be chosen. There is no player to choose, and no engine timeout, so a dispatched picker would
  park a modal nobody can answer. Instead the rows are **read without ever showing the window** and
  come back as the pick's result, exactly like a sub-menu — same `opened` status, same continuation,
  same menu. Choosing a row then runs the engine's own row-runner, which calls the picker's own
  selection handler with that row — the identical path the window's OK button takes. Rows are
  ordinary menu entries, so the safety denylist and `safeActCalls` filter a recipe exactly as they
  filter any affordance. Only enabled rows are offered: the engine folds skill, funds and
  ingredients into that one flag, so an unaffordable dish is never on the menu. A picker whose
  choices cannot be answered, or that offers nothing, is **refused** — never dispatched, because
  for those the engine's own default is the hang.
- **A slow action runs** (clean the dishes, cook the meal). This is the only case that *dispatched*
  something, so the response is a bare acknowledgment with **no menu** — nothing to pick, so the agent
  waits. When it finishes and the Sim goes idle, `queue_idle(caused_by)` delivers the fresh menu:
  *"you finished cooking — what now?"*

**A drill-down is not an act, and the record must not pretend otherwise.** Opening a sub-menu settles
on the wire as its own status (`opened`), never as `acted`: nothing ran, so it must not reach
`decision` as a completed action with the parent's label, and RECENT LIFE (§5) must never
narrate a meal the Sim did not cook. The Sim's stated intent still survives on the row — it is the
*outcome* that stays open until a leaf is actually dispatched.

**An open choice is the whole menu.** While a window or a sub-menu is standing, the phone, the
inventory and the fridge across the room are all unreachable until it is answered — that is the
game's own rule, and offering them alongside would be a menu no player could ever see, inviting
the agent to wander off mid-choice and strand the window it just opened. The owner holding the
continuation owns the entire menu; every other owner contributes nothing. The rule is
per-continuation and owner-agnostic: nothing in it knows what a picker or a recipe is.

So a "chain" is not a multi-step API; it is `act → (when free) the next options → act`, over and over.
Whether the next options are a sub-menu that opened, the affordances of a world the action changed, or
a retry after a failure, the model receives the identical thing — a menu, delivered the moment the Sim
is free — and never has to know which case produced it.

```mermaid
sequenceDiagram
    participant AI as Agent
    participant Srv as Server
    participant Mod as Mod (game)
    Mod->>Srv: event { available_actions: [cook, …] }
    Srv->>AI: prompt (menu + state)
    AI->>Srv: act(cook)
    Note over Mod: opens a sub-menu — nothing runs,<br/>Sim still idle
    Mod->>Srv: result { available_actions: [grilled cheese, salad, …] }
    Srv->>AI: resume — the sub-menu, straight away
    AI->>Srv: act(grilled_cheese)
    Srv->>Mod: dispatch grilled_cheese
    Note over Mod: Sim is now BUSY cooking
    Mod->>Srv: ack — no menu
    Note over Srv,AI: turn ends · the agent is NOT asked<br/>while the Sim is busy
    Note over Mod: …cooks… FINISHES → idle,<br/>a plate now exists
    Mod->>Srv: queue_idle(caused_by) { available_actions: [eat, …] }
    Srv->>AI: prompt ("you finished cooking — what now?")
    AI->>Srv: act(eat)
```

**Two delivery timings, one rule.** When the Sim is free at once (a sub-menu, an instant or failed
action), the menu comes back *immediately*, as the **within-turn resume** (bounded by `MAX_TOOL_HOPS`
so a drill-down can never loop unpaid). When the Sim is busy, the menu **waits** and arrives *later* as
the **consequence event**, the moment the action finishes. Both hand the agent an `available_actions`,
keyed only on whether the Sim is free — never on what kind of action it was. This is also why
continuity across a long action lives in RECENT LIFE (§5): a chain that spans game-minutes is stitched
by fresh events carrying fresh menus, never a request held open, which keeps the token cost of a whole
life bounded.

## 4. The prompt is a life in progress, and the game is invisible

[`prompts.ts`](../apps/control-plane/lib/prompts.ts) does not assemble a document. It assembles a
**conversation the Sim is already having with its own days**, because that is the difference
between living a life and being handed a character to play.

**The system prompt holds only what is true before anything happens today** — how you exist, who
you are, what you remember. It is the same bytes turn after turn, which is also the only part
worth caching:

| # | Layer | What it carries |
|---|---|---|
| 1 | SELF | "You are a person living your own life." One self-concept, stated once |
| 2 | WHO YOU ARE | stable, game-authored facts as **prose a person would say** — "You work as an Astronaut, four steps into it", "Mortimer is close to you, and there is a lot between you" — plus the Sim-written **SOUL** (§5) |
| 3 | MEMORIES | the compressed older past (§5), continuous with the identity above it, under no title |

**Everything that has happened is real alternating turns.** Each past decision is an **assistant**
message carrying the Sim's own recorded sentence; what prompted it, what it did on autopilot, and
what failed are **user** messages, because the world is what says those. The Sim's own words are
never replayed to it as narration inside a system prompt — doing that is what made the whole
context read as a dossier about somebody else.

**The present moment is the last thing said to it**: what the body is saying, what is within
reach, and the event — in that order, in one final user message. Every volatile byte therefore
sits below the stable prefix *by construction*, not by convention.

The message array is normalised before it is sent: it opens on the world, never on the Sim; no two
turns of the same voice sit together; no turn is empty. Providers behind OpenRouter disagree about
all three, and some hard-error.

**Nothing is rendered as a reading.** Motive numbers become things a person feels, and a motive at
or above the Sim's own comfort threshold is **silent** — nobody thinks "bladder: okay". The
thresholds are the Sim's own `critical_need`/`comfort_need`, the same ones the survival fallback
scores with, so the word it reads and the urgency it is acted on by cannot diverge. Money is
approximate and carries no currency glyph. Relationships are bands, never scores. Levels and
skills are ordinal words, never integers. `world.day` is **not rendered at all**: it is a 0–6
weekday index, and printing it as "day 3" states something false, wraps every seven days, and
mis-orders the very window it labels.

**The reflection kinds receive no present moment.** A Sim summarising its week has no business
being told its current motives, the time and its bank balance; it receives its identity, its
memories, and the window it is reflecting on.

Identity is stated once, up top, so the model spends attention on "what should I do" not "who am I".
Empty sections are omitted, never rendered as a bare header — and no section title is ever printed
at the agent at all. The layer names above are OURS: they name the structure for the code and for
the researcher reading a recorded turn, and a person does not live under headings.

**The decision.** On the autonomous path the model either calls exactly one tool or nothing, and
**either way states it in one first-person, present-tense sentence — what it wants and why — even
when it does nothing** ("too wiped for the gym, letting it pass"). That single line is what it reads
back tomorrow (§5); a decision with no stated reason is a hole in its own memory.

**No game, simulation or player framing may appear.** Motive numbers are rendered as things a person
feels; build mode becomes "the walls and furniture around you are being rearranged", no operator
behind it; `ai.chat` is an *intrusive thought* the Sim may act on or dismiss, never a command — a
player-directed Sim is not living its own life, so that would be a corrupted arm of the experiment,
not one of its arms. A test asserts a forbidden-word list across every prompt the code authors. It
cannot police text the *game* supplies: an interaction's own name reaches the model as the game wrote
it.

**The operator's clock is part of that invisibility: pause, resume and fast-forward do not exist for
the agent.** A person's life has no pause button, so none of the three may ever surface as an event,
a prompt line, or an EVENT framing — the agent's only time is the sim clock (`sim_day` / `sim_hour`),
and a paused world is *experienced as nothing*: no time passes, nothing happens, no turn marks the
gap. The machinery already enforces this from both ends — `game_speed` is consumed by the gates
**above** the model call (a fast-forwarded event is refused before any prompt exists, §6) and never
rendered by the prompt builder; the mod emits no clock events (a pause is not an affordance, and the
event-bus salience set carries no clock members); and tempo measured in **sim time** (§6) makes the
invisibility literal — a frozen clock schedules nothing, so there is no repeated identical prompt for
the agent to notice, the déjà vu a wall-clock heartbeat would have produced. The forbidden-word test
pins the vocabulary (`paused`, `unpause`, `fast-forward`, `game speed`) in every code-authored layer.

## 5. Memory: a narrated present, compressed into a remembered past

The Sim remembers at three time-scales, plus a personality that is not time-scaled at all.
Everything the agent reads back is its **own** account, in its own voice; the ground truth is kept
separately in the research record (§7), so realistic forgetting never loses the researcher any data.

**RECENT LIFE — the current window, in full**
([`recent-life.ts`](../apps/control-plane/lib/recent-life.ts)). The decisions since the last **memory
flush** rendered as a first-person chain, rebuilt every turn from **`decision`** — the one durable
per-turn record (§7), written in the same transaction as the turn itself, so a hole here can only ever
mean the Sim genuinely did nothing. Refusals are excluded by predicate, never narrated. It is not a
fixed count; it is the **whole un-flushed window**
(`memory_flush_interval_days`, below).

- A **deliberated** decision reads in the Sim's own words — "want to make eggs because I'm starving".
- An **autopilot** act (a drive-fallback or game-autonomy action, which carries no authored reason)
  reads as the bare thing done — "grabbed a plate of leftovers" — so reflex is visibly lighter than
  choice, and nothing synthetic is invented for it or fed to the reflection.
- A **thought** the Sim let pass occupies a slot exactly like an act.
- A **failed** action is marked; a success is silent, and `dispatched` (the game hasn't reported yet)
  is not a failure.

The window is bounded by `abs_ticks`, the monotonic tick count, and **cannot** be `sim_day` (a
weekday index that wraps 0..6, which emptied the window every Sunday). When a player loads an earlier
save the clock goes backwards; the bound is what stops the Sim remembering a future the reload undid.

**PERIOD and STAGE memory — the compressed past** (`memory`, [`memories.ts`](../apps/control-plane/lib/memories.ts)).
The **memory flush** runs on its own per-Sim schedule — `memory_flush_interval_days` (sim-days, default
**7**, one sim-week). Each time that many sim-days have elapsed since the last flush, a scheduled turn
— distinct from an ordinary decision — distils the decisions since the last flush into one **period
memory** and resets RECENT LIFE's window; on age-up, a stage's period memories collapse into one lossy
**stage** summary. Making the cadence configurable, not fixed at a week, lets an event-dense life
compress often and a quiet one rarely. The compression *is* the forgetting — small things fade, only
what the Sim would still carry remains — but the rows are never deleted, so the researcher keeps the
whole trajectory while the agent experiences realistic decay. A duration gate, measured from `abs_ticks`
(never a hardcoded day table), keeps a short life honest: a stage lived **≤1 sim-day** leaves no
summary; **more than a day but under one flush interval**, a stage summary only; **≥ one flush
interval**, a final period memory then the stage summary. The prompt's MEMORIES layer shows the **last
two prior stages' summaries + this stage's period notes** — resolution rising toward the present —
while RECENT LIFE carries the live, un-flushed window.

**SOUL — personality, not time-scaled** (a `memory` row with `kind='soul'`). What the Sim has
concluded about itself: likes, dislikes, self-understanding. The **soul reflection** runs on **its own**
per-Sim schedule — `soul_reflection_interval_days` (sim-days, default **7**) — deliberately
*independent* of the memory flush: the two may share a value, but they are **never hardcoded
together**, because a Sim can compress its recent days often while its sense of self changes only
slowly. Each reflection **amends** the soul, never rewrites it, and it is capped so it stays a
character sketch, not a diary. The soul is **agent-only** — humans see it read-only, and the config
PATCH refuses it — and must never contradict the game-authored facts in WHO YOU ARE; it is an
addendum to them.

The soul is **versioned, not overwritten**: each reflection appends a new `soul` row and the current
soul is simply *the newest valid one*. It therefore lives beside the period and stage memories rather
than as a column on the Sim, because it is the same kind of thing — something the model wrote about
its own past, produced by exactly one committed reflection. That also makes a save reload behave
correctly for free: invalidating a rewound timeline's rows by tick restores the soul the Sim actually
had at that point, which an overwritten column could never do.

**Two independent schedules, each exactly-once, parallel only when they coincide.** The memory flush
and the soul reflection are separate scheduled turns on their own intervals, each **exactly-once** via
a forward-only claim on *its own* period index — the reservation is a row in `reflection_job`, one
live job per lane per Sim (§7) — so a save-reload or a repeated trigger can never write two. When both fall due on the same tick they run as two parallel model calls that never see each
other's output (`Promise.allSettled`, so one failing cannot sink the other); when their cadences differ
they simply run apart. The flush call records **what happened this window**; the soul call is fed
**every period memory so far plus the current window's stream** — the whole remembered life — so its
self-understanding is drawn from everything the Sim has been, not just the last stretch. The soul
reflection is also where the Sim, once, at teen, may **choose its aspiration** (a `set_aspiration` tool
the mod executes as a game write — the goal lives in the game's own aspiration system, never a table
of ours).

```mermaid
flowchart TD
    F["memory_flush_interval_days elapsed"] --> FL["memory flush · not a decision turn"]
    FL --> WM[("memory · kind=period")]
    R["soul_reflection_interval_days elapsed"] --> RS["soul reflection · not a decision turn"]
    RS -->|"reads every period memory + the current window"| SM[("memory · kind=soul · new revision")]
    AU["age-up"] --> SG["stage summary<br/>this stage's period memories · lossy"]
    SG --> ST[("memory · kind=stage")]
    FL -. run in parallel when both fall due .- RS
```

## 6. The decision path

[`decide.ts`](../apps/control-plane/lib/decide.ts). Gates run cheapest-first, and **the order is the
design** — each one below was a real defect once.

| # | Gate | Outcome when it fires |
|---|---|---|
| 1 | scope has a real `player_id` + `sim_id` | **400 at the parse boundary, nothing recorded** — one strict envelope (§1), so a scopeless event is a malformed request, not a decision outcome |
| 2 | the key's tenant owns this Sim | **403, nothing recorded** |
| 3 | `status = enabled` (else a human is playing the Sim) | **no record — left completely alone** |
| 4 | **tempo** — `min_response_interval_sim_min` (pulse, in **sim-minutes on the Sim's own clock**) since the last response **to a raw world event**; and a heartbeat that arrived while the Sim was not idle | **unrecorded noop — no row, and no admission claimed** |
| 5 | — *`trace.begin()`* — | *from here on, everything is recorded* |
| 6 | on lot | `off_lot` |
| 7 | `game_speed <= 1` | `fast_forward` |
| 8 | **dedupe claim** — one claim per `(scope, dedupe_key)` | `deduped` |

The request first acquires the per-Sim lease. Immediately before **each logical generation**—ordinary,
scheduled memory, scheduled soul, stage summary, or resumed turn—it re-reads cumulative USD spend,
checks the shared request deadline, and renews that lease. Immediately before every physical provider
attempt or retry, it atomically claims the per-hour call slot. A scheduled generation can therefore
consume the remaining budget and cause the later ordinary generation in the same request to fall
through without another provider call. The USD budget sums the **cost OpenRouter reports for each
call** (§7) — and because OpenRouter prices every generation by the
exact model that served it, a Sim whose model is switched **mid-life** is billed each stretch at that
stretch's model automatically, with no price table to keep and no earlier call re-priced. Budget or
rate exhaustion does not end the turn — it **falls through to the survival fallback** (§2) rather than a
dead noop, so the Sim keeps living even when we cannot ask the model. When the fallback runs, a loop guard refuses
the same action after `max_consecutive` in a row so a stuck need cannot pin the Sim to one act.

Three things about the order are load-bearing:

- **Ownership before the record, everything else after.** An ownership refusal is an authentication
  failure, not a decision outcome. Recording it would let anyone holding *any* valid key inject rows
  into another tenant's research record just by naming their `player_id` (§F3).
- **The record holds only events the agent actually saw.** The not-running gate and the tempo/pulse
  gate sit *above* `trace.begin`, so a paused Sim, a throttled event, or a heartbeat that arrived
  mid-action all leave **no row at all** — they were never part of the Sim's lived experience, and
  storing them would let the world hook's flood on a busy lot masquerade as decisions the Sim made.
  The tempo gate paces *responses*, not paid calls: `max_llm_calls_per_hour` already caps spend; this
  is the different question of whether a person would plausibly react to six things in one second.
- **Tempo paces raw events; a continuation of the agent's own act chain is not an event.** A
  drill-down hop — a pick that opened a sub-menu and dispatched nothing — is the middle of ONE
  deliberate act, delivered on `/v1/tools/result` (§2), and must never wait on the pulse. Two
  consequences carry that rule. The tempo gate runs *above the ingress claim* (`tempoRefusal`,
  invoked by the ingress layer before `claimIngress`): the admitted request is the currency a
  parked chain resumes on, and a throttled background event that claimed it anyway would sever the
  chain mid drill-down and re-pace the Sim to one hop per interval. And the clock it reads counts
  only decisions that settled a real event: **a chain is paced from the event it answered, never
  from the act it ends on** — every resumed hop, the finally dispatched act included, is recorded
  with no event of its own and never re-arms the gate, because otherwise the length of our own
  tool loop would set how often the world may interrupt the Sim, and a model that deliberates
  longer would live in a quieter world than one that answers at once. A chained hop skips tempo
  and *only* tempo: `MAX_TOOL_HOPS`, the per-hour call cap, budget, deadline and the lease still
  bind every hop. The mod holds its own routine emissions while one deliberate turn is in flight
  for the same reason — every admitted publication revokes the request already in flight; the hold
  lapses only once that turn stops *proving* it is still settling, never merely for taking long.
  Urgent events still preempt, and `queue_idle` still bypasses everything.
- **Tempo runs on the Sim's clock, and it is the only life-pacing knob that ever did otherwise.**
  The pulse is measured in **sim-minutes** (1,500 `abs_ticks` each — EA's own constant, ~1.5 real
  seconds at normal speed) against the last event-settling row's `abs_ticks`, never against wall
  time. That completes a clean split the reflection intervals (§5, sim-days) already started:
  **life pacing runs on the game's clock; spend caps** (`max_llm_calls_per_hour`, the USD budget)
  **run on ours** — two clocks, each fit for exactly one job. Three consequences fall out for
  free. A **paused world schedules nothing**: the delta stops growing, so at most one call
  survives a pause and the frozen world stops being billed — and, with §4's invisibility rule,
  the pause leaves no repeated-identical-prompt déjà vu for the agent to notice. A **backward
  clock jump is a save reload**: the delta goes negative and the gate treats the interval as
  elapsed — the restored timeline has genuinely waited, and pacing it from a future the reload
  undid would freeze the Sim. And an event that **carries no clock cannot be paced** — it passes,
  because tempo is pacing, not a spend cap, and the per-hour cap still binds it.

A dedupe key the mod did not supply is derived once, for every event type:
`${type}:${sim}:${sim_day}:${sim_hour}`. There is no per-type table, because there is no longer any
such thing as a known event type. It is never keyed on `event_id` — the mod reuses that on retry.

## 7. Storage: one PostgreSQL, one schema

[`schema.ts`](../packages/db/schema.ts) is the canonical definition; `packages/db/drizzle/` holds the
generated migrations, which are never hand-written. Connection is postgres.js through Drizzle
([`client.ts`](../packages/db/client.ts)); every query that matters is hand-written SQL.

**Migrations are append-only, and a database is never disposable.** A schema change adds the *next*
migration (`bun run db:generate`); the existing ones are never regenerated, squashed, renamed or
deleted, because the migration list *is* the record of how every database — including one holding a
Sim's whole life — reaches the current schema. Editing that history silently strands anything already
migrated, and the damage is invisible until a real save is on the line. This replaces an earlier
convention that re-emitted a single baseline and reset both databases: honest while the tables were
empty, unusable the moment a life is worth keeping. The only command that destroys data is
`db:destroy`, which is named to be hard to type by accident and belongs to no routine flow. A change
that cannot be expressed as a forward migration is a change to reconsider, not to force.

**One schema, twenty tables, one write mode.** Everything lives in `public` — fifteen tables of ours
plus better-auth's five (`auth_*`). There is no `sim.*` / `research.*` split, no operational-versus-
analytical divide, and no surrogate bridge between them. Three rules replace all of it:

- **Identity is the natural key.** A Sim is `(player_id, sim_id)` everywhere, so every table declares
  **real foreign keys** and every one of them reaches `auth_user` by following them. The old
  `research.sim` / `sim_uid` bridge existed *only* because one schema could not reference the other;
  with one schema it is deleted, and with it the `scope` string key (`player_id ‖ U+001F ‖ sim_id`)
  that stood in for a composite key.
- **One write mode.** Every table is written **in the same transaction as the operational statements
  of the same request**, so the record can never disagree with what the Sim actually did.
- **One time type.** `timestamptz` for every instant, so a TTL is `now() - interval '…'` evaluated by
  Postgres rather than by whichever process computed it. The game's own clock is separate —
  `abs_ticks` / `sim_day` / `sim_hour` — and moves **backwards** on a save reload, so it must never
  order anything.

| Table | Purpose |
|---|---|
| `player` | binds one install's `player_id` permanently to the first tenant that presented it (§9) |
| `sim` | the complete singleton state of one driven Sim: identity, tenancy, the control-epoch fence, the human-chosen model/budget/tempo (**sim-minutes**, §6), and the memory/soul/stage clock — including the two **independent reflection intervals** (§5) |
| `capture_session` | one zone session per player, **at most one active**, with a monotonic ordinal so a stale session reads as superseded; inactive rows are permanent tombstones |
| `mod_request` | the exactly-once transport receipt: claim the immutable body, or **replay the exact committed response** — what makes an ambiguous delivery safe rather than double-acted |
| `parked_turn` | the durable half-finished turn parked across the dispatch/result round trip (§2) |
| `decision_lease` | at most one model decision in flight per Sim |
| `event_dedupe` | a TTL'd claim on one `(Sim, dedupe_key)` so an event and the reconciling heartbeat can never both act |
| `reflection_job` | one **forward-only, exactly-once, reclaimable** reservation per due reflection lane — where §5's claim physically lives |
| `memory` | everything the model wrote about its own past and self: period summaries, stage summaries, **and the soul** (§5) |
| `run` | **the unit of comparison** — one Sim under one immutable `(model, config_digest)` |
| `game_event` | one row per admitted event with the complete replay input: payload, the verbatim action space offered, and the Sim's own observed state at that moment |
| `decision` | one row per entry in the Sim's timeline — every outcome it lived through and every refusal the server issued, with the narration RECENT LIFE is rebuilt from (§5) |
| `llm_call` | one row per **physical provider attempt**, from admission against the per-hour cap to its served model, usage and cost |
| `mod_health` | the latest generation-fenced in-game runtime health per Sim, upserted in place |
| `user_setting` | per-tenant settings — **including that account's provider credential** |

There is deliberately **no goal table**: a life goal is the game's own aspiration, which the Sim
steers by calling `set_aspiration` during reflection and the game then tracks natively (§5).

`claim()` and `acquireLease()` are **single atomic statements**
([`ledger.ts`](../packages/db/ledger.ts)). Splitting them back into read-then-write would break them:
every statement is an `await`, so two events could both observe "free" and both proceed.

A Sim registers itself `unconfigured` and will not act until a human picks a model and presses start.

**Recording is on the request path, and that is the trade.** An earlier design wrote the record in
batches off the request path, "so a slow database can never delay a decision". That property is gone:
a Postgres stall now stalls the turn. It was also only ever half true — a turn already blocked on
several synchronous statements before anything was recorded, so the queue protected *the record*, not
the loop. What the trade buys is worth more than what it cost: the record is **atomic with the
decision** (it cannot survive a turn that didn't happen, or miss one that did), every fact table has
**real foreign keys** instead of soft links into a droppable island, and the cumulative budget is
**exact** rather than lagging a flush interval. Rows can no longer be dropped under load, so there is
no drop counter to reconcile and no class of "the record and the Sim disagree" bug left to have.

**A run is the unit of comparison**, keyed by `(sim, model, config_digest)` — changing the model *or*
the configuration opens a new run, so two models are never averaged together. A partial unique index
enforces at most one open run per key, in the database.

**How spend is priced — one row, both gates.** A single `llm_call` row serves the two questions that
used to need three tables. It is `INSERT`ed **before** the call under the per-Sim rate mutex, so
`count(*)` over the last hour is the **exact** per-hour cap; it is `UPDATE`d after with the served
model, token usage, and **the cost OpenRouter reports for that generation, taken verbatim**, so
`sum(cost_usd)` for a Sim is its **exact** lifetime spend. There is **no per-model price table to
maintain**, because OpenRouter already prices each generation by the exact model and upstream provider
that served it (routing and markup included). That is what makes spend **model-dynamic for free**: a
Sim whose model is **switched mid-life** has every call priced by whatever actually answered it, and
its lifetime spend is the sum over *all* its calls, across every run a model change opened. The served
model and token counts are kept alongside — for telemetry, per-model efficiency comparison, and as a
cross-check on the billed number; for a provider that reports no cost (a self-hosted model) the tokens
and model are still recorded and there is simply no dollar spend to bill.

### Tenancy

better-auth owns the five `auth_*` tables ([`auth-schema.ts`](../packages/db/auth-schema.ts)):
accounts, sessions, and the API keys the mod authenticates with. They sit in `public` like everything
else; only the SQL relation names carry the prefix, and better-auth's own model keys are untouched.

**The life view is a read-only surface** — the per-Sim timeline (§10, [`lib/life.ts`](../apps/control-plane/lib/life.ts))
is our own UI reading our own database. It is not an untrusted consumer, so it needs no role, no grant,
and no separate connection: it is a plain query. Ownership is proved in the SQL of every read — each
query scopes by the authenticated `user_id`, resolving a Sim by its stable `sim_id` — and the row list
holds a strict column allowlist that never projects an auth hash or a heavy text column. Credentials are
protected the way everything else is, by the tenant check on the verified API key (§9), not by a schema
boundary.

## 8. What gets recorded

Every request outcome the Sim *lived through*, including the ones that never reach a model — otherwise
"the model chose to do nothing" and "the model was never asked" look identical in the data
(`DECISION_OUTCOMES` in [`schema.ts`](../packages/db/schema.ts)):

**What the Sim lived through** — `act` · `drive` · `reflect` · `noop` · `deduped` · `off_lot` ·
`fast_forward` · `loop_guard` · `no_actions` · `rejected_action` · `error`

**The server's own refusals** — `budget` · `no_lease` · `capacity` · `deadline`

The second group is new and the distinction is load-bearing. A refusal gets a row so the record
survives, but it is **not** something the Sim experienced, so the tempo clock, the loop guard, the
novelty damper and the memory cursor all exclude it **by predicate** (`LIVED_OUTCOMES` in
[`ledger.ts`](../packages/db/ledger.ts)). That rule used to live invisibly in *which code path called
the writer*; now it is a condition anything can check, and a test pins it — a budget refusal must not
pace the Sim by our own bookkeeping.

Two outcomes are narrower than they look. An act the **engine** chose while the model was thinking is
recorded as `drive`, not as a separate witnessed-autonomy source — from the record's point of view a
reflex is a reflex, whoever produced it. And a budget or rate-cap fallback that still *acted* is also
`drive`, with the cause in `error`, because the Sim did do the thing; only the reason it was chosen
deterministically differs.

There is deliberately **no `no_sim` outcome**: a scopeless event fails the one strict envelope and is
refused **400** before any gate (§6 gate 1), so it is a malformed request rather than something the
Sim lived through. An outcome no code path can emit is worse than no outcome at all — every query
grouping by it reports a silent, permanent zero.

`reflect` is a first-class outcome, not a noop: the scheduled reflection turn (§5) consolidates memory
and must be visible in the record as something other than "the model did nothing".

What is deliberately **absent** is the counterpart to §6: a not-running Sim, a throttled event, and a
mid-action heartbeat leave **no row**, because they were never the Sim's experience — recording them
would let the world hook's flood on a busy lot masquerade as decisions. The wire vocabulary is
coarser than the record's — `noop` on the wire covers several outcomes. Two worth knowing:

- **`fast_forward`** — the *engine* refused, because the player fast-forwarded. Recording it as a
  plain noop would credit the model with a decision it never made.
- **`rejected_action`** — the model named an action the game never offered. Filed under plain `noop`
  this would hide a real per-model failure mode inside the do-nothing bucket.

A crash is an outcome too, recorded as `error` and answered **200**: the mod raises on any non-2xx
inside the game's tick, so a server fault would otherwise become a visible game fault.

## 9. Safety and security invariants

**Safety is a denylist on affordances, not an allowlist on tools.** Enumeration surfaces everything
the game affords, including death, debug, cheat and mod-admin interactions. Two layers, both in
[`actions.ts`](../apps/control-plane/lib/actions.ts), and the second is not optional:

1. `isBlocked()` withholds dangerous/debug/cheat/mod-admin affordances from the menu — label regex,
   compacted brand stems (`wicked`, `mccc`, `basemental`…), category substrings, plus any per-Sim
   extra patterns.
2. `safeActCalls()` drops any `action_id` the model returns that was not on the menu it was given,
   and `interpretActArgs()` refuses one whose `label` names a different line. Shaping the menu alone
   is insufficient — models name actions they were never offered.

**The gate reads a menu-scoped reference and a label echo.** A line prints as `[a3] Chat — Bella`,
and the `act` enum is `a0`, `a1`, … — two characters, minted per menu in the order the lines print
(`menuRefs`, one walk shared by the renderer, the enum and the gate). The 64-hex id never reaches
the model at all: it stays on the wire, in `decision`, in recency/dedupe/loop-guard and in the mod's
own resolver, and `interpretActArgs` resolves the pair back to it before anything is dispatched. It
was costing ~37 tokens **twice** per decision — once on its line, once in the enum — for an
unguessability the gate never relied on.

*Why that is exactly as closed as the hash was.* The strength here is **set membership**, not
secrecy: `safeActCalls` builds its set from the `actions` array, and `interpretActArgs` resolves
against **the same array that was rendered** — one array, built once in `body-decision.ts` and
handed to the renderer, the tool and the gate inside a single call frame. A set of references is as
closed as a set of hashes; everything outside it is refused either way, and a reference means
nothing in any other menu. What a short reference *does* change is where a slip lands: a typo'd
hash resolved to nothing, a typo'd reference lands on a live neighbour. That is what the required
**echo** closes: the agent copies back everything the line printed after the brackets, object
included (`Chat — Bella`, not `Chat`), because a label alone does not name a line — a menu offers
"Chat" once per Sim it can reach. A reference and words that were never printed on one line are not
a choice anyone was offered, and the turn is a `rejected_action`, never an act.

`safeActCalls` also **caps the model to exactly one action per turn**. A body does one thing at a
time, and nothing downstream can undo a second dispatch: two acts meant the Sim was told to cook and
to sleep in the same tick and the game resolved that race however it liked, while
`decision` — named after the first call — claimed one action had been taken. The cap lives
in that one function precisely because both the first turn and the resumed turn pass through it.
Nothing is lost from the record: the model's full reply is stored verbatim on `llm_call.response_text`, so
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
| [`lib/actions.ts`](../apps/control-plane/lib/actions.ts) | dynamic action space, denylist, the grouped menu and its per-menu references, `safeActCalls`, drive-fallback need-utility scoring |
| [`lib/prompts.ts`](../apps/control-plane/lib/prompts.ts) | the layered prompt |
| [`lib/recent-life.ts`](../apps/control-plane/lib/recent-life.ts) | RECENT LIFE — the current period's narrated decision chain from `decision` |
| [`lib/memories.ts`](../apps/control-plane/lib/memories.ts) | the compressed past — period + life-stage memory selectors and rendering |
| [`lib/agent.ts`](../apps/control-plane/lib/agent.ts) | owns durable `parked_turn` park/resume state, result claims, and settlement receipts |
| [`lib/llm.ts`](../apps/control-plane/lib/llm.ts) | Vercel AI SDK → OpenRouter; captures the **served model**, **token usage**, and OpenRouter's **reported cost** per response (§7) |
| [`lib/auth.ts`](../apps/control-plane/lib/auth.ts) | API-key tenancy, ownership claim, provider credentials |
| [`lib/better-auth.ts`](../apps/control-plane/lib/better-auth.ts) | human sessions + the `@better-auth/api-key` plugin |
| [`lib/control.ts`](../apps/control-plane/lib/control.ts) | Sim registration, configuration, start/stop |
| [`lib/life.ts`](../apps/control-plane/lib/life.ts) | the read-only Sim-life query layer behind the timeline — ownership proved in SQL, exact-string totals, a strict column allowlist (§7) |
| [`app/api/v1/`](../apps/control-plane/app/api/v1) | the mod-facing endpoints — deliberately thin |
| `app/(control)/` | the browser UI — `/sims` and `/settings` |
| `app/(control)/sims/` | the roster — every household, its Sims as cards, each configured in place |
| `app/(control)/sims/[householdId]/[simId]/` | one Sim's life, in two tabs — info (totals · minimap · memory rail) and turns (day grid · turn list · the `?turn=` panel beside it) |
| [`components/sims/`](../apps/control-plane/components/sims) | the per-Sim controls — configure / start / stop, mounted by both the roster card and the life page |

**Database** (`packages/db/`)

| Path | Role |
|---|---|
| [`schema.ts`](../packages/db/schema.ts) | the canonical `public` schema — 20 tables, real foreign keys |
| [`auth-schema.ts`](../packages/db/auth-schema.ts) | better-auth's five `auth_*` tables, in `public` like everything else |
| [`ledger.ts`](../packages/db/ledger.ts) | dedupe, lease, counters, spend, and the one per-turn recording transaction — hand-written SQL |
| [`encoding.ts`](../packages/db/encoding.ts) | `jsonSafe` + `stableStringify` — jsonb safety and the config digest's stable input |
| [`run.ts`](../packages/db/run.ts) | `configDigest` — what opens a new run (§7) |
| [`client.ts`](../packages/db/client.ts) | the one pool |
| `drizzle/` | generated migrations |

**Mod** (`sims4_ai_mod/ai_sim_mod/`)

| Path | Role |
|---|---|
| [`main.py`](../sims4_ai_mod/ai_sim_mod/main.py) | cheat commands, Sim/scope providers |
| [`event_hooks.py`](../sims4_ai_mod/ai_sim_mod/event_hooks.py) | the AOP **interaction** hook → `POST /v1/events`, per-Sim debounce, the `caused_by` finish-callback |
| [`game_events.py`](../sims4_ai_mod/ai_sim_mod/game_events.py) | the game **event-bus** hook (`TestEvent`) → moods, buffs, whims, skills, life events, dynamic types |
| [`available_actions.py`](../sims4_ai_mod/ai_sim_mod/available_actions.py) | `describe()`, the full pie menu + always-available phone & map (go-anywhere), nearest-first enumeration, execution |
| [`lifecycle.py`](../sims4_ai_mod/ai_sim_mod/lifecycle.py) | zone spin-up/teardown wiring (installs both event hooks) |
| [`heartbeat.py`](../sims4_ai_mod/ai_sim_mod/heartbeat.py) | the idle keep-alive — wakes the agent when the Sim goes quiet with no pending event |
| [`game_thread.py`](../sims4_ai_mod/ai_sim_mod/game_thread.py) | marshals work onto the sim thread |
| [`injector.py`](../sims4_ai_mod/ai_sim_mod/injector.py) | the function injector used to wrap EA methods |
| [`sim_context.py`](../sims4_ai_mod/ai_sim_mod/sim_context.py) | the state snapshot (dynamic visible motives, aspiration, mood…) sent with every event |
| [`tool_executor.py`](../sims4_ai_mod/ai_sim_mod/tool_executor.py) | dispatches `act` and the one sanctioned game write, `set_aspiration` |
| [`http_client.py`](../sims4_ai_mod/ai_sim_mod/http_client.py) | stdlib HTTP, `X-API-Key` |
| [`player_id.py`](../sims4_ai_mod/ai_sim_mod/player_id.py) | stable opaque `player_id` |
| [`chat_ui.py`](../sims4_ai_mod/ai_sim_mod/chat_ui.py) | in-game notifications |

Enumeration and execution touch EA's interaction structures, which are not thread-safe, so both run
on the sim thread via `game_thread`. Every action uses `SOURCE_SCRIPT_WITH_USER_INTENT` and
`QueueInsertStrategy.NEXT`, which arms the engine's post-user-interaction autonomy delay — otherwise
the game's own autonomy fills the gaps between our decisions and the record cannot tell the two
apart. Actions run at `Priority.High`. The push priority is not always `High`, and the rule is
uniform rather than a list of exceptions: **any act dispatched onto a body that is still busy is
pushed at `Priority.Critical`** — the strictly greater priority required to displace the running
`High` interaction — **and still *runs* at `High`**, so a later reaction can preempt it in turn. That
covers both ways a busy body can arise: an admitted external-event act captured while the Sim was
busy (§2), and a **resumed** act whose body is still occupied — a sub-menu leaf chosen mid-chore is
exactly this (§3). Everything else pushes at `High`. The disposition is server-owned operational
context and is **never exposed to the model tool**; the model asks to act, not to interrupt.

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
authenticated surface under `/api/control/*` (`sims`, `settings`, `keys`, `models`, `mod`).

### One refusal envelope on `/api/control/*`

Every refusal on the control surface is the same shape, built by the one owner in
`lib/control-api.ts`:

```json
{ "error": { "code": "SIM_RUNNING", "message": "Stop the Sim before removing its model.",
             "hint": "optional — the next step a person can take",
             "detail": "optional — machine-readable specifics, never prose" } }
```

`code` is for the program, `message` is a sentence written to be shown to a person, and successes
use `Response.json` directly because the platform already owns that.

The rule exists because this envelope has exactly **one reader** — `components/sims/mutate.ts` —
and a second shape would either reach the user as `[object Object]` or force that reader to carry
a fallback for both. A reader that tolerates two shapes is one that has stopped noticing when
either is wrong. The absent-session refusal in particular is spelled **once**
(`notSignedIn()`); it was previously hand-written at eight call sites and had already drifted into
two body shapes and three different sentences for the identical condition.

Registration is deliberately split from the event path: events only fire for Sims the game will let
us act for, so registering there meant an unselected Sim never appeared in the control plane, could
never be enabled, and therefore never fired an event.
