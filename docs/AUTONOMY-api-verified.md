# Sims4AI — Verified Sims 4 API Reference

> Compiled from decompiled EA `simulation/*` Python (multiple independent dumps: `johndpope/sims4-ai-engine`, `Coffee-Boyy/Sims4TikTokMod`, `sil3nt884/sims4_python`, `leisiyu/TheSims4EventListener`) cross-checked against current S4CL (`DeviantGameMods/Sims4CommunityLibrary`, formerly `ColonolNutty` — old URLs now 404). Where two dumps spanning the game's lifetime agree, the API is stable across patches. Reference enum members **by name, never by ordinal** — several enums gained members over time.

Confidence tags: **[VERIFIED]** = read directly in decompiled source. **[LIKELY]** = strongly inferred / single-source. **[UNVERIFIED]** = needs a running game.

---

## ⭐ LOAD-BEARING FINDING: Thread affinity of alarm callbacks

**Alarm callbacks (both sim-time and real-time) run on the game's single main simulation thread — the same thread that mutates all Sim state.** [VERIFIED] via the full, lock-free call chain:

```
Zone.update(absolute_ticks)              # simulation/zone.py — native C++ calls this each frame
  → TimeService.update()                 # simulation/time_service.py
      → sim_timeline.simulate(now, …)    # simulation/scheduling.py — plain heapq event loop
      → wall_clock_timeline.simulate(now)
          → AlarmElement._run(timeline)  # simulation/elements.py
              → callback(alarm_handle)   # YOUR CODE, on the sim thread
```

`scheduling.py` / `elements.py` / the timeline contain **zero `threading`/locks**. There is no script-side worker pool. `Zone.update` has no Python caller — it is invoked from native each frame on the engine's single simulation thread.

### What this means for the marshalling pump — the design's key question answered

| Question | Answer |
|---|---|
| Does a game-thread-marshalling pump work? | **YES.** A repeating alarm's callback runs on the sim thread and may safely mutate Sim state. |
| Can the HTTP thread call `alarms.add_alarm(...)` directly? | **NO.** `add_alarm` mutates the timeline `heapq` and a module-global dict **with no locking**, concurrently with the sim thread's `simulate()`. Off-thread calls are a data race that can corrupt the heap. A "zero-delay alarm scheduled from the HTTP thread" is **not** a safe marshalling primitive. |
| The safe pattern | Create **one** long-lived repeating alarm **once, from the sim thread** (inside a zone-spin-up hook or a `sims4.commands` handler — both already run on the sim thread). The HTTP thread pushes jobs onto a stdlib `queue.Queue` (thread-safe); the alarm callback (on the sim thread) drains the queue and performs the mutations. Zero third-party deps. |
| Alternative marshalling primitive | `sims4.commands.execute(cmd, connection)` routes through native and runs the command on the sim thread (the Scumbumbo "command server" mechanism). Queue+repeating-alarm is simpler and stays in Python. |

**Only unknown:** the exact native C++ that calls `Zone.update`. But there is provably no script-side worker thread, so callbacks cannot run anywhere else. Treated as **[VERIFIED]**.

---

## Domain: Alarms / Threading / Time

Import path: `import alarms`, `import clock`, `import date_and_time`, `import services`.

### `alarms.add_alarm` [VERIFIED]
```python
def add_alarm(owner, time_span, callback, repeating=False,
              repeating_time_span=None, use_sleep_time=True):
```
- `owner` — **non-None and weakref-able**; auto-cancels when GC'd. Keep a strong ref (a mod singleton), not a throwaway. `None` → `ValueError('Alarm created without owner')`.
- `callback` — receives the **`AlarmHandle`** as its single arg: `callback(alarm_handle)`, not `callback()`.
- `time_span` — a `TimeSpan` (sim-time).
- `use_sleep_time=True` → schedule off `timeline.now` (accurate, catches missed repeats); `False` → off `timeline.future` (lossy).
- **Returns `None` if `TimeService` isn't up** (explicit guard). Null-check the handle.

### `alarms.add_alarm_real_time` [VERIFIED]
```python
def add_alarm_real_time(owner, time_span, callback, repeating=False, use_sleep_time=True):
```
- Wall-clock time; **keeps firing while the game is paused** (good for a heartbeat/queue drain).
- **No TimeService guard** — dereferences `ts.wall_clock_timeline.now`; raises `AttributeError` before start / after stop. Guard it yourself.

### `alarms.cancel_alarm(handle)` / `handle.cancel()` [VERIFIED]
No plural `cancel_alarms`. `AlarmHandle`: `.cancel()`, `.owner`, `.timeline`, `.get_remaining_time() -> TimeSpan`, `.finishing_time -> DateAndTime`.

### `clock` intervals [VERIFIED]
```python
clock.interval_in_sim_minutes/seconds/hours/days/weeks(n)     # -> TimeSpan, for add_alarm
clock.interval_in_real_seconds/minutes/hours/days/weeks(n)    # -> TimeSpan, for add_alarm_real_time
clock.ClockSpeedMode: PAUSED=0 NORMAL=1 SPEED2=2 SPEED3=3 INTERACTION_STARTUP_SPEED=4
```
`interval_in_real_seconds` uses `TICKS_PER_REAL_WORLD_SECOND = 1000`.

### `date_and_time` [VERIFIED]
```python
create_time_span(days=0, hours=0, minutes=0)   -> TimeSpan
create_date_and_time(days=0, hours=0, minutes=0) -> DateAndTime
TimeSpan(delta_ticks)  # .in_ticks/seconds/minutes/hours/days/weeks(), .in_real_world_seconds(); TimeSpan.ZERO/ONE
DateAndTime(int)       # DateAndTime + TimeSpan -> DateAndTime; DateAndTime - DateAndTime -> TimeSpan
```

### Services / clock [VERIFIED]
```python
services.time_service()        # .sim_timeline, .wall_clock_timeline (both None before start()/after stop()); .sim_now/.sim_future
services.game_clock_service()  # .now()->DateAndTime, .clock_speed (PROPERTY, not a call)->ClockSpeedMode, .set_clock_speed(), .request_pause(name)/.unrequest_pause(name)
services.current_zone()
```

### Pause semantics [VERIFIED]
- **Sim-time alarms freeze while paused** (game clock doesn't advance).
- **Real-time alarms keep firing while paused** (`time_service.update()` runs every RUNNING frame regardless of pause). Nothing fires while the zone is not loaded / not RUNNING.

**Usage**
```python
import alarms, clock, queue
class _Owner: pass
self._owner = _Owner()                      # strong ref!
self._jobs = queue.Queue()                  # HTTP thread .put(); pump drains
def _pump(handle):
    while True:
        try: job = self._jobs.get_nowait()
        except queue.Empty: break
        job()                               # runs on sim thread
self._h = alarms.add_alarm_real_time(self._owner, clock.interval_in_real_seconds(0.1), _pump, repeating=True)
```
Sources: `simulation/alarms.py`, `clock.py`, `date_and_time.py`, `time_service.py`, `zone.py`, `scheduling.py`, `elements.py` (johndpope); S4CL `common_alarm_utils.py` confirms current arg order.

---

## Domain: Careers / Work

Import: `import services`; access via `sim_info.career_tracker` (may be `None`).

### `CareerTracker` — module `careers.career_tracker` [VERIFIED]
```python
sim_info.career_tracker            # CareerTracker or None
.careers                           # dict: career.guid64 (int) -> Career   (KEY IS AN INT, not the object)
.__iter__()                        # yields Career objects
.get_career_by_uid(career_uid)     # -> Career or None
.has_career() / .has_work_career()
.get_at_work_career()              # -> Career at work, or None
.get_on_assignment_career()
.available_for_work(career)        # -> bool (guard before sending to work)
.currently_at_work                 # property -> bool
.currently_during_work_hours       # property -> bool
.career_currently_within_hours     # property -> Career whose hours contain 'now' (rabbit-hole aware)
sim_info.careers                   # shortcut property (EA uses .values())
```

### `Career` action methods — module `careers.career_base` [VERIFIED]
```python
def attend_work(self, interaction=None, start_tones=True):    # line 1730 — DON'T call directly; internal to rabbit-hole flow
def leave_work_early(self):                                   # 1714
def leave_work(self, left_early=False):                       # 1751
def request_day_off(self, reason):                            # 419  (reason = CareerTimeOffReason)
def quit_career(self, post_quit_msg=True, update_ui=True, test_event_origin=…):  # 1871
def promote(self, levels_to_promote=1):                       # 1831
def put_sim_in_career_rabbit_hole(self):                      # 1687
def go_to_work_early(self):        # only on active/University careers, NOT base Career
```
- **No `call_in_sick`** → use `request_day_off(CareerTimeOffReason.FAKE_SICK)`.
- **No `quit`** → `quit_career(...)`; tracker-level `remove_career(uid, …)` / `quit_quittable_careers(…)`.

### `CareerTimeOffReason` — module `careers.career_ops` [VERIFIED]
```python
NO_TIME_OFF=0  PTO=1  FAKE_SICK=2  MISSING_WORK=3  WORK_FROM_HOME=4
```
Vacation day ≈ `request_day_off(PTO)` then `career.add_pto(-1)`.

### Status / schedule — `Career` properties [VERIFIED]
```python
.is_work_time  .is_late  .current_work_duration  .on_assignment  .start_time
.get_next_work_time(offset_time=None, check_if_can_go_now=False,
                    consider_skipped_shifts=True, ignore_pto=False)  # -> (best:TimeSpan, start:DateAndTime, end:DateAndTime) or (None,None,None)
.time_until_end_of_work()
.can_work_early()          # BASE returns False; overridden True on active careers
.level (0-based) / .user_level (1-based UI) / .overmax_level
.current_level_tuning / .next_level_tuning / .current_track_tuning
```

### The definitive "Go To Work" flow [VERIFIED]
Mirror EA's Live command `careers.send_to_work` (`server_commands/career_commands.py`) — **a direct tracker/Career call, NOT pushing a super-interaction yourself**:
```python
import services
sim_info = services.active_sim_info()
ct = sim_info.career_tracker
if ct is not None and ct.careers:
    career = next(iter(ct))                       # or by guid64/category
    if ct.available_for_work(career):             # guard!
        if career.can_work_early():
            career.go_to_work_early()             # active: Get to Work / University / Get Famous
        else:
            career.put_sim_in_career_rabbit_hole() # standard rabbit-hole careers
```
- Rabbit-hole path → `rabbit_hole_service().put_sim_in_managed_rabbithole(...)`; the service drives the Sim off-lot and calls `attend_work` internally.
- Active path → `go_to_work_early()` internally builds an `InteractionContext(SOURCE_SCRIPT_WITH_USER_INTENT, Priority.High, insert_strategy=LAST)` and `push_super_affordance(work_early_affordance, target, context, career_uid=…)`.
- Leave-early: `ct.get_at_work_career().leave_work_early()`. Stay-late: `career.extend_career_session()` (once/session, guarded by `career.career_session_extended`).

**Caveats:** `career.is_active` distinguishes active vs rabbit-hole [LIKELY, from S4CL usage; tuning field `active_career_type` is [VERIFIED]]. Per-career `work_early_affordance` instance name is tuning-defined [UNVERIFIED].

Sources: `careers/career_base.py`, `career_tracker.py`, `career_interactions.py`, `career_ops.py`, `server_commands/career_commands.py` (Coffee-Boyy `97d59fb0`); S4CL `common_sim_career_utils.py`.

---

## Domain: Interactions & Finishing Callbacks

Import block (module paths [VERIFIED] via S4CL `common_sim_interaction_utils.py`):
```python
from interactions.aop import AffordanceObjectPair
from interactions.base.interaction import Interaction
from interactions.base.super_interaction import SuperInteraction
from interactions.context import InteractionSource, InteractionContext, QueueInsertStrategy
from interactions.interaction_finisher import FinishingType
from interactions.priority import Priority
import services, sims4.resources
```

### `Sim.push_super_affordance` — module `sims.sim` [VERIFIED]
```python
def push_super_affordance(self, super_affordance, target, context, **kwargs):
```
- `super_affordance`: tuned interaction **class**, or a `str` guid (auto-resolved via INTERACTION instance manager).
- `target`: object/Sim **instance** (may be `None` for self-interactions).
- `context`: **must be a real `InteractionContext`** — passing `None` crashes downstream (`aop.test_and_execute` dereferences `context.sim/.source/.priority/.insert_strategy`). **Never pass None.**
- Returns the `aop.test_and_execute(context)` result (falsy on failure, truthy = queued/executed).
- Sibling `test_super_affordance(...)` = test only, no execute.

### `InteractionContext.__init__` — module `interactions.context` [VERIFIED]
```python
def __init__(self, sim, source, priority, run_priority=None, client=None, pick=None,
             insert_strategy=QueueInsertStrategy.LAST, must_run_next=False,
             continuation_id=None, group_id=None, shift_held=False, carry_target=None,
             target_sim_id=None, bucket=InteractionBucketType.BASED_ON_SOURCE, …):
```
3 required positionals: **`sim`** (Sim instance, not SimInfo), **`source`** (`InteractionSource`), **`priority`** (`Priority`).

### `InteractionSource` (Int enum) [VERIFIED]
```
PIE_MENU=0  AUTONOMY=1  BODY_CANCEL_AOP=2  CARRY_CANCEL_AOP=3  SCRIPT=4
UNIT_TEST=5  POSTURE_GRAPH=6  SOCIAL_ADJUSTMENT=7  QUICKTIME=8
GET_COMFORTABLE=9  SCRIPT_WITH_USER_INTENT=10
```
Also exposed as class constants: `InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT`, etc. **No `USER`, `GET_TO_WORK`, or `SCRIPT_WITHOUT_USER_INTENT` members exist.** For "player meant this", use `SOURCE_SCRIPT_WITH_USER_INTENT` (S4CL default).

### `QueueInsertStrategy` / `Priority` [VERIFIED]
```
QueueInsertStrategy: LAST=0  NEXT=1  FIRST=2
Priority (interactions.priority): Low=1  High=2  Critical=3   # newer builds add PriorityExtended.SubLow=0
```

**Recommended construction (S4CL `create_interaction_context`):**
```python
context = InteractionContext(sim, InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT,
    Priority.High, run_priority=Priority.High, insert_strategy=QueueInsertStrategy.NEXT)
sim.push_super_affordance(affordance, target, context)
```

### Finishing callback — module `interactions.base.interaction` [VERIFIED]
```python
def register_on_finishing_callback(self, callback):     # callback(interaction) — ONE arg
def unregister_on_finishing_callback(self, callback):
```
- Callback gets the **interaction itself** (`interaction_finisher.py`: `self._on_finishing_callbacks(self._interaction)`).
- Fires on **every** finishing move (cancel/natural/reset/killed), can fire more than once, does **not** auto-unregister. Inspect `interaction.finishing_type` / `interaction.finisher.is_finishing_*`.
- Liability alternative: `interaction.add_liability(key, liability)` — `liability.release()` runs at interaction end (cleanup hook).

### `FinishingType` (Int enum) — module `interactions.interaction_finisher` [VERIFIED]
Current members (newer builds add `WAIT_IN_LINE` after SOCIALS, `ROUTING_FORMATION` after WEDDING):
```
KILLED AUTO_EXIT DISPLACED NATURAL RESET USER_CANCEL SI_FINISHED TARGET_DELETED
FAILED_TESTS TRANSITION_FAILURE INTERACTION_INCOMPATIBILITY INTERACTION_QUEUE
PRIORITY SOCIALS [WAIT_IN_LINE] OBJECT_CHANGED SITUATIONS CRAFTING LIABILITY
DIALOG CONDITIONAL_EXIT FIRE WEDDING [ROUTING_FORMATION] UNKNOWN
```
- **No `SUCCESS`, no `CANCELED`/`CANCELLED` member.** "Completed normally" = `NATURAL` (or `AUTO_EXIT` for one-shots). `SUCCESS`/`FAILURE` belong to a **different** enum, `OutcomeResult` [UNVERIFIED here].
- `CANCELED` exists only as a `frozenset` grouping on `InteractionFinisher`. Use `interaction.finisher.has_been_canceled` / `has_been_user_canceled` / `has_been_killed` / `has_been_reset`, not enum comparison.

**"Did it finish successfully?" pattern:**
```python
def _on_finish(interaction):
    if interaction.finishing_type == FinishingType.NATURAL:
        ...                                  # completed normally
    elif interaction.finisher.has_been_user_canceled:
        ...                                  # player canceled
interaction.register_on_finishing_callback(_on_finish)
```

### Idle detection — module `interactions.interaction_queue` [VERIFIED]
```python
sim.queue.running        # currently running/transitioning interaction, or None
iter(sim.queue)          # yields running FIRST, then queued -> len(sim.queue)==0 means fully idle
sim.queue.visible_len()  # user-visible only (excludes running)
sim.si_state             # set of running SuperInteractions; sim.si_state_is_empty()
```
```python
def sim_is_idle(sim):
    if sim is None or sim.queue is None: return False
    return sim.queue.running is None and len(sim.queue) == 0
```
Guard `sim.queue`/`sim.si_state` for `None` (unspawned Sims).

### Resolve affordance by tuning id [VERIFIED]
```python
affordance = services.get_instance_manager(sims4.resources.Types.INTERACTION).get(tuning_id)  # class or None
```
`Types.INTERACTION` [VERIFIED]; `Types.OBJECT/BUFF/TRAIT/SNIPPET/STATISTIC/VENUE` [LIKELY].

Sources: `sims/sim.py`, `interactions/context.py`, `interactions/priority.py`, `interactions/interaction_finisher.py`, `interactions/base/interaction.py`, `interactions/interaction_queue.py` (johndpope + Coffee-Boyy); S4CL.

---

## Domain: Commodity / Statistic Callbacks

Hierarchy: `Commodity → ContinuousStatistic → BaseStatistic`; tracker `CommodityTracker → ContinuousStatisticTracker → BaseStatisticTracker`. Access: `sim_info.commodity_tracker`.

### Tracker read API [VERIFIED]
```python
tracker.get_statistic(stat_type, add=False)   # instance or None
tracker.get_value(stat_type, add=False)       # float; default_value if absent
tracker.__iter__()                            # yields live commodity instances
tracker.add_watcher(callback) -> handle       # callback(stat_type, old_value, new_value); GLOBAL value-change, not threshold
tracker.remove_watcher(handle)
tracker.get_all_commodities()                 # (CommodityTracker) tuple
commodity.get_value()                         # -> _value
commodity.stat_type                           # classproperty -> the class (tracker key)
commodity.min_value / commodity.max_value
```

### Threshold callback — THE core API — module `statistics.base_statistic` [VERIFIED]
Real name is **`create_and_add_callback_listener`** (NOT `add_callback`/`create_and_add_callback` — those don't exist).
```python
def create_callback_listener(self, threshold, callback, on_callback_alarm_reset=None, should_seed=True)
def create_and_add_callback_listener(self, threshold, callback, on_callback_alarm_reset=None, should_seed=True)  # returns listener
def add_callback_listener(self, callback_listener, update_active_callback=True)
def remove_callback_listener(self, callback_listener)   # -> bool; calls listener.destroy()
```
- `threshold` = `sims4.math.Threshold(value=…, comparison=…)`; `comparison` is a plain 2-arg callable — use stdlib `operator.le/ge/lt/gt`. `Threshold(value=20, comparison=operator.le)` fires when `current <= 20`.
- **Callback signature is `callback(stat_instance)`** (one positional; `base_statistic_listener.py`: `self._callback(self._stat)`). Reach the Sim via `stat.tracker.owner`.
- Continuous/commodity stats schedule an **alarm** at the predicted decay crossing (fires at the crossing, not only on writes). Fires if either old or new value satisfies the threshold; does **not** auto-remove.

**Usage**
```python
import operator
from sims4.math import Threshold
def on_hunger_low(stat):
    sim_info = stat.tracker.owner
    ...
commodity = sim_info.commodity_tracker.get_statistic(hunger_type, add=True)
listener = commodity.create_and_add_callback_listener(Threshold(value=-40, comparison=operator.le), on_hunger_low)
# later: commodity.remove_callback_listener(listener)
```

### Value range [VERIFIED]
`commodity.py` INSTANCE_TUNABLES: `min_value_tuning` default **−100**, `max_value_tuning` default **+100**. Standard motives run **−100 … +100** (+100 = full/best). The 0–100 in the UI is a user-value remap; the callback compares the **raw −100..100** value. Non-motive commodities can tune other ranges → **read `stat_type.min_value`/`max_value`, don't hardcode**.

### Persistence [VERIFIED]
**Listeners are NOT saved.** `commodity_tracker.save()/load()` serialize only commodity *values*. On zone teardown `on_remove` sets `_active_callback=None` and destroys alarms. **Re-register every zone load / Sim re-instantiation.**

### Off-lot / rabbit-hole decay [VERIFIED]
- Each commodity tunes `_off_lot_simulation` = `disabled` (default) / `selectable_sims` / `selectable_sims_and_npcs`. **By default a commodity does NOT decay off-lot** (`_can_low_level_simulate` → False → `decay_enabled` off).
- Rabbit-hole (`HiddenReasonFlag.RABBIT_HOLE`): threshold *actions* that push interactions are suppressed until re-instanced.
- On return, values reconciled via `fixup_for_time` / `fixup_on_sim_instantiated` (auto-satisfy curve or linear elapsed), **not** by ticking while away.
- **Implication:** an alarm-scheduled threshold on a frozen off-lot commodity won't fire from decay; and the listener is gone after teardown anyway — re-arm on instantiation.

### Motive types [VERIFIED naming / UNVERIFIED guids]
Tuning names: `motive_Hunger`, `motive_Energy`, `motive_Bladder`, `motive_Hygiene`, `motive_Fun`, `motive_Social`. Resolve the class by GUID at runtime via `get_instance_manager(sims4.resources.Types.STATISTIC).get(guid64)`, or discover live by matching `stat_type.__name__` while iterating `commodity_tracker`. **Exact six GUID64s were not read from an authoritative tuning file — resolve at runtime** (or Lot 51 `Commodity.tdesc`).

Sources: `statistics/base_statistic.py`, `base_statistic_listener.py`, `continuous_statistic.py`, `commodity.py`, `commodity_tracker.py`, `base_statistic_tracker.py`, `core/sims4/math.py` (sil3nt884 `5004c1c7`).

---

## Domain: Social Interactions

### Class locations [VERIFIED]
| Class | Module | Bases |
|---|---|---|
| `SocialSuperInteraction` | `interactions.social.social_super_interaction` | `(SocialInteractionMixin, SocialCompatibilityMixin, SuperInteraction)` |
| `SocialMixerInteraction` | `interactions.social.social_mixer_interaction` | — |
| `MixerInteraction` | `interactions.base.mixer_interaction` | — |
| `InteractionContext` / `InteractionSource` / `QueueInsertStrategy` | `interactions.context` | — |

### Actor vs target — module `interactions.base.interaction` [VERIFIED]
```python
interaction.sim            # ACTOR / initiator (= interaction.context.sim)
interaction.target         # TARGET (= self._target)
interaction.get_participant(ParticipantType.Actor|TargetSim, …)
ssi.target_sim             # SocialSuperInteraction convenience -> get_participant(ParticipantType.TargetSim)
# from interactions import ParticipantType
```

### `Sim.push_super_affordance` (social) [VERIFIED]
Same signature as above. **`target` must be the Sim INSTANCE, not `sim_info`** — resolve via `sim_info.get_sim_instance(...)` (returns `None` if not instanced on lot; null-check).

**Queue a social from our Sim to a target (stdlib-only, S4CL recipe):**
```python
def queue_social(actor_sim, target_sim_info, affordance_id):
    target_sim = target_sim_info.get_sim_instance()
    if target_sim is None: return None
    affordance = services.get_instance_manager(sims4.resources.Types.INTERACTION).get(affordance_id)
    context = InteractionContext(actor_sim, InteractionContext.SOURCE_SCRIPT_WITH_USER_INTENT,
        Priority.High, run_priority=Priority.High, insert_strategy=QueueInsertStrategy.NEXT)
    return actor_sim.push_super_affordance(affordance, target_sim, context, picked_object=target_sim)
```

### Detecting "another Sim socializes toward OUR Sim" [VERIFIED]
- **What you WILL see** via a `push_super_affordance` monkeypatch: when A is directed to socialize with B, the game calls `A.push_super_affordance(chat, B, context)`. In the wrapper `self_sim=A`, `target=B`. Check `target is our_sim and self_sim is not our_sim`. Catches both player- and NPC/autonomy-initiated socials (autonomy uses `source=AUTONOMY=1`).
- **The trap:** the mirror/linked SI that runs *on target B* is built directly via `AffordanceObjectPair` + `interaction_factory` in `SocialSuperInteraction._get_target_aop_and_context` — **NOT** through `push_super_affordance`. You will NOT see a second push "on our Sim." You only see the initiator's single call with `target=our_sim`.
- **Mixers are invisible at this layer** [VERIFIED]: individual lines ("Tell Joke", "Compliment") are `SocialMixerInteraction`s pushed through the social-group/AOP path (`push_super_on_prepare=True`), never `push_super_affordance`. You may occasionally observe the parent super being (re)pushed, never the mixer line.
- **More complete hook:** interaction START — S4CL injects `Interaction._trigger_interaction_start_event` and reads `interaction.sim`/`interaction.target`; catches socials regardless of queue path. `isinstance(interaction, SocialSuperInteraction)` distinguishes a social. [VERIFIED S4CL uses it; strictly-more-complete = [LIKELY]]

Sources: `sims/sim.py`, `interactions/social/social_super_interaction.py`, `interactions/base/interaction.py`, `interactions/base/mixer_interaction.py`, `interactions/context.py` (sil3nt884); S4CL `common_interaction_event_dispatcher.py`, `common_sim_interaction_utils.py`.

---

## Domain: Zone Lifecycle & Objects

### Zone hooks — module `zone`, class `zone.Zone` [VERIFIED, both dumps agree]
```python
def do_zone_spin_up(self, household_id, active_sim_id):   # returns bool (True success / False error)
def on_teardown(self, client):                            # flushes to client, destroys situations/objects
```
Patch `do_zone_spin_up` (call original, bootstrap on `True` return). Patch `on_teardown` to persist **before** calling original (objects alive pre-call, gone post-call). There is **no** mod-facing `on_zone_load`/`on_zone_unload` on `Zone`.

### Active Sim — module `services` + `server.client.Client` [VERIFIED]
```python
services.client_manager() / services.get_first_client()   # None before a zone is loaded
services.sim_info_manager()                                # .get(sim_id), .values()
services.active_sim_info()                                 # null-safe shortcut -> client.active_sim_info
client.active_sim_info     # property -> SimInfo (null-safe, no lot-instance dependency)  <-- prefer this
client.active_sim          # property -> live Sim instance, or None if not instanced
```
`client.active_sim.sim_info` is valid **only when the active Sim is instanced**; prefer `client.active_sim_info`.

### Active-sim-changed [VERIFIED]
```python
client.register_active_sim_changed(callback)     # callback(old_sim, new_sim) — Sim INSTANCES (new may be None)
client.unregister_active_sim_changed(callback)
```
Fired by `notify_active_sim_changed(old_sim, new_sim_info=None)` → `self._active_sim_changed(old_sim, new_sim)`. Callback receives **Sim instances**, not sim_infos (get `.sim_info` off them). **Register inside the zone-spin-up hook** — `get_first_client()` is `None` at import time.

### Object / affordance resolution — module `objects.object_manager` [VERIFIED]
```python
services.object_manager(zone_id=None)          # ObjectManager, or None if no zone; .values() .get(id) .get_all() .get_valid_objects_gen()
manager.get_objects_of_def_id_gen(*definition_ids)   # generator; BARE call yields NOTHING (silent no-op)
manager.get_objects_of_type_gen(*definitions)
manager.get_objects_with_tag_gen(tag) / get_objects_with_tags_gen(*tags) / get_objects_matching_tags(tags, match_any=False)
manager.get_all_objects_with_component_gen(component_definition)
```
- `get_objects_with_definition_id()` **does not exist** (0 refs). Real name is `get_objects_of_def_id_gen(*ids)`.
- `services.affordance_manager()` **does not exist** (0 refs) — use `get_instance_manager(sims4.resources.Types.INTERACTION).get(id)`.

### Canonical injector (Scumbumbo lineage, public-domain, stdlib-only) [VERIFIED]
```python
from functools import wraps
def inject(target_function, new_function):
    @wraps(target_function)
    def _inject(*args, **kwargs):
        return new_function(target_function, *args, **kwargs)
    return _inject
def inject_to(target_object, target_function_name):
    def _inject_to(new_function):
        target_function = getattr(target_object, target_function_name)
        setattr(target_object, target_function_name, inject(target_function, new_function))
        return new_function
    return _inject_to
```
Wrapper's first param is the original function: `(original, self, …)`. Py3.7-safe. (Avoid the `is_injectable`/`inspect.getargspec` variant — removed in Py3.11; unneeded.)

Sources: `zone.py`, `services/__init__.py`, `server/client.py`, `objects/object_manager.py` (Coffee-Boyy + johndpope agree); injector from `convexvr/sims4-vr`.

---

## Corrections to the design (docs/AUTONOMY.md)

- **Alarm-marshalling pump / thread affinity (most important).** Alarm callbacks DO run on the sim thread, so doing the sim work *inside* the callback is correct. BUT the design's "schedule a zero-delay alarm from the HTTP thread to marshal onto the game thread" is **WRONG and unsafe** — `alarms.add_alarm` mutates an unlocked `heapq`/global dict and racing it from the HTTP thread can corrupt the heap. Correct design: create **one** repeating `add_alarm_real_time` alarm **once from the sim thread**, and have the HTTP thread push jobs onto a stdlib `queue.Queue` that the alarm drains.
- **`push_super_affordance` signature.** It is `(super_affordance, target, context, **kwargs)` — three positionals. Any design assuming extra required positionals or a different order is wrong.
- **`InteractionContext` is mandatory and must be real.** Passing `None` as context crashes (`aop.test_and_execute` dereferences `context.sim/.source/.priority/.insert_strategy`). The design must always build a full `InteractionContext(sim, source, priority, …)`; `sim` is the Sim **instance**, not SimInfo.
- **`InteractionSource` members.** There is **no `USER`, `GET_TO_WORK`, or `SCRIPT_WITHOUT_USER_INTENT`**. Existing code building `user_sources` from `InteractionSource.USER`/`GET_TO_WORK` silently yields `None`s (discarded), collapsing to `{PIE_MENU}` and missing player actions routed via `SCRIPT_WITH_USER_INTENT=10`. Match `{PIE_MENU, SCRIPT_WITH_USER_INTENT}` instead.
- **`FinishingType` members.** No `SUCCESS`, no `CANCELED`/`CANCELLED`. "Completed" = `NATURAL` (or `AUTO_EXIT`). Success/failure of the *outcome* is a different enum (`OutcomeResult`). Detect cancellation via `interaction.finisher.has_been_canceled`, not an enum member. Reference members by name (patch added `WAIT_IN_LINE`, `ROUTING_FORMATION`).
- **`affordance_manager` does not exist.** Any design call to `services.affordance_manager()` will `AttributeError`. Resolve affordances via `services.get_instance_manager(sims4.resources.Types.INTERACTION).get(id)`.
- **Object lookup method name.** `get_objects_with_definition_id()` does not exist. Use `get_objects_of_def_id_gen(*ids)` — and note a **bare no-arg call yields nothing**, not "all objects."
- **`go_to_work` mechanism.** There is no single `go_to_work`. Sending a Sim to work is a **direct tracker/Career call** (`put_sim_in_career_rabbit_hole()` for rabbit-hole careers; `go_to_work_early()` for active careers), gated by `career_tracker.available_for_work(career)` — NOT a super-interaction you push yourself. Mirror EA's `careers.send_to_work`. Do **not** call `attend_work` directly (internal to the rabbit-hole flow).
- **"Call in sick" / "quit" naming.** No `call_in_sick` (use `request_day_off(CareerTimeOffReason.FAKE_SICK)`), no `Career.quit` (use `quit_career(...)`).
- **Careers mapping key type.** `career_tracker.careers` is `{int guid64 -> Career}` — key is the tuning id, not the Career object. Guard `career_tracker` for `None` and empty `careers`.
- **Commodity value range.** Raw commodity values the callbacks compare are **−100..100**, not the 0–100 shown in the UI. Read `stat_type.min_value`/`max_value` rather than hardcoding.
- **Commodity threshold API name.** It's `create_and_add_callback_listener(threshold, callback, …)` with `callback(stat_instance)` and a `sims4.math.Threshold(value, comparison=operator.le/ge)`. Names like `add_callback` don't exist.
- **Off-lot freezing.** Commodities do **not** decay off-lot by default (decay frozen unless the commodity opts into `_off_lot_simulation`); values are reconciled via `fixup_for_time` on return. Threshold listeners are runtime-only and destroyed on teardown — **re-register every zone load**.
- **Active-sim-changed callback shape.** `register_active_sim_changed(cb)` calls `cb(old_sim, new_sim)` with **Sim instances** (not sim_infos), and must be registered after a zone exists, not at import time.
- **Prefer `client.active_sim_info` over `client.active_sim.sim_info`** ✅ *applied in `sims4_ai_mod/ai_sim_mod/sim_context.py:get_active_sim_info` — `active_sim` is None off-lot, so the old form raised `AttributeError` and killed the whole context snapshot* (the latter is `None` when the active Sim isn't instanced).
- **Social-target detection blind spot.** A `push_super_affordance` monkeypatch sees the initiator's single call (`target=our_sim`) but **not** the mirrored SI that runs on the target Sim (built via AOP, bypassing `push_super_affordance`), and **never** sees individual social mixer lines. For robust "our Sim was talked to", hook interaction START (`Interaction._trigger_interaction_start_event`) instead.

---

## Still must be verified in-game (Phase 0)

- [ ] **Native thread identity of `Zone.update`.** Confirm empirically (log `threading.get_ident()` inside an alarm callback vs the HTTP thread) that alarm callbacks and interaction execution share one thread and it differs from the HTTP server thread. (Script-side evidence is conclusive; this is the one native-boundary confirmation.)
- [ ] **Queue+repeating-alarm marshalling works end-to-end.** Register one `add_alarm_real_time` pump from the spin-up hook, push a state-mutating job from the HTTP thread, confirm it executes with no heap corruption over sustained load.
- [ ] **Real-time alarm keeps firing while the game is paused** (heartbeat survives player pause) and stops when the zone is torn down.
- [ ] **`push_super_affordance` return value truthiness** maps to actually-queued/executed for the affordances Sims4AI pushes.
- [ ] **Exact six motive GUID64s** (`motive_Hunger/Energy/Bladder/Hygiene/Fun/Social`) — resolve live by iterating `commodity_tracker` and matching `stat_type.__name__`, or from STATISTIC tuning.
- [ ] **`OutcomeResult` members** (SUCCESS/FAILURE) — not opened this pass; pull if the design needs interaction *outcome* success vs mere completion.
- [ ] **Per-active-career `work_early_affordance`** instance/resource names, and whether `Career.is_active` is a plain property (currently [LIKELY] from S4CL usage).
- [ ] **Presence of newer enum members on the live build**: `FinishingType.WAIT_IN_LINE`/`ROUTING_FORMATION`, `PriorityExtended.SubLow=0`, and any `InteractionSource` additions — use `getattr(..., default)` until confirmed on the target patch.
- [ ] **`sims4.resources.Types` members** beyond `INTERACTION` (`OBJECT/BUFF/TRAIT/SNIPPET/STATISTIC/VENUE`) — [LIKELY], confirm at runtime.
- [ ] **Full "go to work" round-trip in-game** for both a rabbit-hole career (`put_sim_in_career_rabbit_hole`) and an active career (`go_to_work_early`), including the `available_for_work` guard behavior.
- [ ] **Interaction-START hook completeness** for social-target detection (does hooking `_trigger_interaction_start_event` reliably catch NPC-initiated greetings toward our Sim, including the AOP-built mirror SI).