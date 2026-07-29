# Python 3.7 stdlib only.
#
# DYNAMIC PERCEPTION — the second half of the event system. The world hook (event_hooks._notice)
# already fires for every INTERACTION in the zone, with the type derived from the affordance, no
# catalogue. But a life is more than interactions: a mood flips, a buff lands, a skill levels, a
# whim completes, a promotion, an age-up, a need bottoms out. Those are STATE events, not
# interactions, so the world hook never sees them.
#
# The game already emits all of it through its OWN event bus — services.get_event_manager() +
# the TestEvent vocabulary. We subscribe to the life-meaningful subset and forward each as an
# ordinary event, exactly like the world hook: the agent perceives the full texture of its life,
# and "you got hungry" is one event among dozens the game already fires — no hardcoded need list.
#
# The type string is derived MECHANICALLY from the game's own enum member name (CamelCase -> snake),
# never a hand-maintained map. The payload is deliberately thin: the event is the WAKE ("something
# about you changed"); the detail is in RIGHT NOW (current mood/needs), which the agent reads anyway.
#
# Registration deliberately uses the one EA EventManagerService contract verified in the extracted
# target-build source: `register(handler, event_types)` and matching `unregister`. Every member in the
# allow-set is required for a valid research interval. A missing member or incomplete registration is
# rolled back and reported in `health()`; gameplay continues through the world hook and heartbeat.

import logging
import math
import re
import threading

import services
import sims4.resources
from objects.components.state_change import StateChange

from . import driven, event_hooks, game_thread, sim_context

_log = logging.getLogger("sims4ai.game_events")

# WHAT WE SUBSCRIBE TO: everything this build emits, minus what another owner already carries.
#
# This used to be a hand-written tuple of 36 names. The shipped build has 159 TestEvent members, so
# 77% of the game's own vocabulary reached the mod and stopped there — including MoneyLoot and
# OnLootMoneyChange, i.e. the Sim could find money and never notice. Worse, a curated list is
# invisible to every future pack by construction, which contradicts the one rule this system has
# (ARCHITECTURE.md 3: "no catalogue of event types ... read live from the game's own vocabulary").
#
# The exclusions below are STRUCTURAL, not a taste list. Each names a reason that stays true for
# members nobody has seen yet, which is what makes this survive a pack.

# The world hook already fires for every interaction; re-registering these would double every act.
_OWNED_BY_THE_WORLD_HOOK = ("Interaction",)

# The HUMAN'S client, not the Sim's life: a panel the player opened, a button they pressed. A Sim
# cannot perceive a UI, and forwarding one would put the game's interface in its head.
_THE_OPERATORS_SCREEN = ("UI", "Ui")

# Bus machinery: sentinels and bookkeeping ticks that are not things that happen to anybody.
_MACHINERY = frozenset((
    "Invalid",
    "UpdateAllEvent",
    "UpdateObjectiveData",
    "TestTotalTime",
    "TestedGameOptionChanged",
    "LoadingScreenLifted",
    "OnBuildBuyReset",
    "OnExitBuildBuy",
    "ExitedPhotoMode",
    "HouseholdSplitPanelClosed",
    "LiveEventStatesProcessed",
))


def salience_members(test_event):
    """Every member of this build's TestEvent that is a thing that happens to a Sim.

    Enumerated from the enum itself, so a pack that adds an event needs no code change here.
    """
    names = []
    for name in dir(test_event):
        if not name or not name[0].isupper():
            continue
        if name.startswith(_OWNED_BY_THE_WORLD_HOOK) or name.startswith(_THE_OPERATORS_SCREEN):
            continue
        if name in _MACHINERY:
            continue
        try:
            member = getattr(test_event, name)
        except Exception:
            continue
        # A member carries its own name; a nested class or helper does not.
        if getattr(member, "name", None) is None:
            continue
        names.append(name)
    return tuple(sorted(names))


_UNSERIALIZABLE = object()
_JS_MAX_SAFE_INTEGER = 9007199254740991


def _fresh_health(zone_generation):
    return {
        "zone_generation": zone_generation,
        "subscribed_members": [],
        "missing_members": [],
        "counters": {"handled": 0, "emitted": 0, "filtered": 0},
        "errors": [],
    }


_STATE_LOCK = threading.Lock()
_registration = None       # (zone_generation, manager, sink, tuple(members))
_health = _fresh_health(None)


def _begin_health(zone_generation):
    global _health
    with _STATE_LOCK:
        _health = _fresh_health(zone_generation)


def _health_matches(zone_generation):
    return _health.get("zone_generation") == zone_generation


def _increment(zone_generation, counter, amount=1):
    with _STATE_LOCK:
        if _health_matches(zone_generation):
            _health["counters"][counter] += amount


def _record_error(zone_generation, stage, error, member=None):
    detail = {"stage": str(stage), "message": str(error)}
    if member is not None:
        detail["member"] = str(member)
    with _STATE_LOCK:
        if not _health_matches(zone_generation):
            return
        _health["errors"].append(detail)
        del _health["errors"][:-8]


def health(zone_generation=None):
    """JSON-safe current state-bus health, fenced to one zone generation."""
    with _STATE_LOCK:
        registration = _registration
        installed = registration is not None and registration[0] == _health["zone_generation"]
        snapshot = {
            "zone_generation": _health["zone_generation"],
            "installed": installed,
            "healthy": installed and not _health["missing_members"] and not _health["errors"],
            "subscribed_members": list(_health["subscribed_members"]) if installed else [],
            "missing_members": list(_health["missing_members"]),
            "counters": dict(_health["counters"]),
            "errors": [dict(item) for item in _health["errors"]],
        }
    if zone_generation is not None and snapshot["zone_generation"] != zone_generation:
        return {
            "zone_generation": zone_generation,
            "installed": False,
            "healthy": False,
            "subscribed_members": [],
            "missing_members": [],
            "counters": {"handled": 0, "emitted": 0, "filtered": 0},
            "errors": [{
                "stage": "generation_fence",
                "message": "state bus health belongs to zone generation %s" % (
                    snapshot["zone_generation"],
                ),
            }],
        }
    return snapshot


def _event_type_string(event):
    """The game's enum member name, mechanically snake-cased — dynamic, no hand-maintained map.
    BuffBeganEvent -> buff_began ; MoodChange -> mood_change ; CareerPromoted -> career_promoted."""
    name = event.name
    if not isinstance(name, str) or not name:
        raise ValueError("TestEvent member has no name")
    name = re.sub(r"Event$", "", name)                      # drop the redundant suffix
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)     # CamelCase -> Camel_Case
    return name.lower()


def _wire_value(value, depth=0, key=None):
    claims_sim_id = key == "sim_id" or (
        isinstance(key, str) and key.endswith("_sim_id")
    )
    if claims_sim_id:
        return str(value) if type(value) is int and value > 0 else _UNSERIALIZABLE
    if isinstance(value, bool) or value is None:
        return value
    if type(value) is int:
        return str(value) if abs(value) > _JS_MAX_SAFE_INTEGER else value
    if isinstance(value, str):
        return value
    if type(value) is float:
        return value if math.isfinite(value) else _UNSERIALIZABLE
    if depth >= 2:
        return _UNSERIALIZABLE
    if isinstance(value, dict):
        out = {}
        for key, child in list(value.items())[:12]:
            encoded = _wire_value(child, depth + 1, str(key))
            if encoded is not _UNSERIALIZABLE:
                out[str(key)] = encoded
        return out or _UNSERIALIZABLE
    if isinstance(value, (list, tuple, set, frozenset)):
        out = []
        for child in list(value)[:12]:
            encoded = _wire_value(child, depth + 1)
            if encoded is not _UNSERIALIZABLE:
                out.append(encoded)
        return out or _UNSERIALIZABLE
    name = getattr(value, "__name__", None) or getattr(value, "name", None)
    if name:
        return str(name)
    if hasattr(value, "sim_id"):
        try:
            return sim_context.wire_sim_id(value)
        except (TypeError, ValueError):
            return _UNSERIALIZABLE
    ident = getattr(value, "id", None)
    if type(ident) is int and ident > 0:
        return str(ident)
    return _UNSERIALIZABLE


def _translate(event, resolver):
    """(type, payload) for one game event. Type is the mechanical enum-name transform. Payload is
    deliberately bounded — safe event kwargs carry useful detail while RIGHT NOW remains the
    authoritative full state —
    so we never guess per-event resolver keys (which are UNVERIFIED and vary by TestEvent)."""
    payload = {}
    # DataResolver keeps the event's actual arguments in this exact field.
    for key, value in list(resolver.event_kwargs.items())[:12]:
        encoded = _wire_value(value, key=str(key))
        if encoded is not _UNSERIALIZABLE:
            payload[str(key)] = encoded
    return _event_type_string(event), payload or None


def _motive_emergency(sim_info, resolver):
    """Resolve the entered buff's exact live motive and evaluate its native thresholds."""
    if sim_info is None:
        return False
    buff = sim_info.Buffs.get_buff_by_type(resolver.event_kwargs["buff"])
    if buff is None:
        return False
    stat_type = services.get_instance_manager(sims4.resources.Types.STATISTIC).get(buff.commodity_guid)
    if stat_type is None:
        return False
    tracker = sim_info.get_tracker(stat_type)
    statistic = None if tracker is None else tracker.get_statistic(stat_type)
    if statistic is None or not statistic.is_visible:
        return False
    value = statistic.get_value()
    failure = stat_type.commodity_failure
    distress = stat_type.commodity_distress
    if (failure is not None and failure.threshold.compare(value)) or (
        distress is not None and value <= distress.threshold_value
    ):
        return True
    threshold = stat_type.ui_visible_distress_threshold
    return threshold.comparison.function(value, threshold.threshold_value)


class _EventSink:
    """One long-lived handler registered for every SALIENCE member. The manager registers GLOBALLY,
    so it may hand us any Sim in the zone — we keep only our driven Sims, exactly like the world hook.
    """
    def __init__(self, zone_generation):
        self.zone_generation = zone_generation

    def _urgent(self, sim_info, event, resolver):
        if event.name == "SimDeathTypeSet":
            return True
        if event.name == "BuffBeganEvent":
            return _motive_emergency(sim_info, resolver)
        if event.name == "ObjectStateChange":
            return any(value.new_client_state.ops.get(StateChange.SET_FIRE) is not None
                       for value in resolver.custom_keys)
        return False

    def handle_event(self, sim_info, event, resolver):
        # EventManagerService may still have an old callback in flight during teardown. It must not
        # attach itself to a newly loaded zone or mutate that zone's counters.
        if game_thread.generation() != self.zone_generation:
            return
        _increment(self.zone_generation, "handled")
        try:
            try:
                urgent = self._urgent(sim_info, event, resolver)
            except Exception as e:
                urgent = False
                _record_error(self.zone_generation, "urgent", e, _event_type_string(event))
                _log.warning("[Sims4AI] game_events: urgency inspection failed: %s", e)
            etype, payload = _translate(event, resolver)
            if sim_info is None:
                emitted = event_hooks.emit_all(etype, payload=payload, urgent=urgent)
                if emitted:
                    _increment(self.zone_generation, "emitted", emitted)
                else:
                    _increment(self.zone_generation, "filtered")
                return
            if not driven.contains(sim_info):
                _increment(self.zone_generation, "filtered")
                return
            # Let emit() use the same wall clock as every other path; its per-Sim debounce is the
            # throttle, so one Sim cannot starve another.
            if event_hooks.emit(etype, payload=payload, sim_info=sim_info, urgent=urgent):
                _increment(self.zone_generation, "emitted")
            else:
                _increment(self.zone_generation, "filtered")
        except Exception as e:
            # Never raise into EventManagerService, but never hide a degraded handler either.
            _increment(self.zone_generation, "filtered")
            try:
                member = _event_type_string(event)
            except Exception:
                member = "unknown"
            _record_error(self.zone_generation, "handle_event", e, member)
            _log.warning("[Sims4AI] game_events: handler failed for %s: %s", event, e)


def _registered_names(manager, sink, names, members):
    return [
        name
        for name, member in zip(names, members)
        if manager.is_registered_for_event(sink, member)
    ]


def _rollback(manager, sink, members, zone_generation, stage):
    if not members:
        return
    try:
        manager.unregister(sink, tuple(members))
    except Exception as e:
        _record_error(zone_generation, stage, e)
        _log.warning("[Sims4AI] game_events: rollback failed: %s", e)


def install(zone_generation=None):
    """Atomically subscribe every required TestEvent member for one zone generation."""
    global _registration
    if zone_generation is None:
        zone_generation = game_thread.generation()
    if zone_generation is None:
        _begin_health(None)
        _record_error(None, "install", "no active zone generation")
        _log.warning("[Sims4AI] game_events: cannot install without an active zone generation")
        return False

    with _STATE_LOCK:
        existing = _registration
    if existing is not None and existing[0] == zone_generation:
        return health(zone_generation)["healthy"]
    if existing is not None and not teardown(existing[0]):
        return False

    _begin_health(zone_generation)
    try:
        from event_testing.test_events import TestEvent
    except Exception as e:
        _record_error(zone_generation, "import", e)
        _log.warning("[Sims4AI] game_events: event_testing unavailable: %s", e)
        return False
    try:
        em = services.get_event_manager()
    except Exception as e:
        _record_error(zone_generation, "event_manager", e)
        _log.warning("[Sims4AI] game_events: no event manager: %s", e)
        return False
    if em is None:
        _record_error(zone_generation, "event_manager", "services.get_event_manager() returned None")
        _log.warning("[Sims4AI] game_events: services.get_event_manager() returned None")
        return False

    # Whatever THIS build emits. There is no required list to be missing from: a member that does
    # not exist here simply is not part of this build's vocabulary, which is a fact about the
    # install, not a fault in it.
    names = salience_members(TestEvent)
    if not names:
        _record_error(zone_generation, "resolve_member", "TestEvent exposes no usable members")
        _log.warning("[Sims4AI] game_events: TestEvent exposes no usable members")
        return False
    members = tuple(getattr(TestEvent, name) for name in names)
    sink = _EventSink(zone_generation)
    try:
        # Canonical EA EventManagerService contract. There are no aliases, reflective method
        # probes, or single-event fallbacks: a target build without this exact contract is invalid.
        em.register(sink, members)
    except Exception as e:
        # EA's canonical unregister ignores members this handler does not own, so the exact desired
        # tuple safely removes any prefix register() installed before raising.
        _rollback(em, sink, members, zone_generation, "rollback_partial_registration")
        _record_error(zone_generation, "register", e)
        _log.warning("[Sims4AI] game_events: register failed: %s", e)
        return False

    try:
        registered_names = _registered_names(em, sink, names, members)
    except Exception as e:
        _rollback(em, sink, members, zone_generation, "rollback_unverifiable_registration")
        _record_error(zone_generation, "verify_registration", e)
        _log.warning("[Sims4AI] game_events: could not verify registration: %s", e)
        return False

    if registered_names != list(names):
        registered_set = set(registered_names)
        missing = [name for name in names if name not in registered_set]
        _rollback(em, sink, members, zone_generation, "rollback_incomplete_registration")
        with _STATE_LOCK:
            if _health_matches(zone_generation):
                _health["missing_members"] = list(missing)
        for name in missing:
            _record_error(zone_generation, "verify_registration", "member was not registered", name)
        _log.warning(
            "[Sims4AI] game_events: incomplete registration; missing: %s", ", ".join(missing),
        )
        return False

    with _STATE_LOCK:
        if _health_matches(zone_generation):
            _health["subscribed_members"] = list(names)
            _registration = (zone_generation, em, sink, members)
    _log.info("[Sims4AI] game_events: subscribed to %d game events", len(members))
    return True


def teardown(zone_generation=None):
    """Unsubscribe the exact member tuple installed for this generation."""
    global _registration
    with _STATE_LOCK:
        pair = _registration
    if pair is None:
        return True
    registered_generation, em, sink, members = pair
    if zone_generation is not None and zone_generation != registered_generation:
        _log.warning(
            "[Sims4AI] game_events: ignored stale teardown for generation %s; active is %s",
            zone_generation, registered_generation,
        )
        return False
    try:
        em.unregister(sink, members)
    except Exception as e:
        _record_error(registered_generation, "unregister", e)
        _log.warning("[Sims4AI] game_events: unregister failed: %s", e)
        return False
    with _STATE_LOCK:
        if _registration is pair:
            _registration = None
    return True


def reset_for_test():
    global _health, _registration
    with _STATE_LOCK:
        _registration = None
        _health = _fresh_health(None)
