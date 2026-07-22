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
import re
import threading
import time

import services
import sims4.resources
from objects.components.state_change import StateChange

from . import event_hooks, game_thread

_log = logging.getLogger("sims4ai.game_events")

# Life-meaningful STATE events. Interactions are deliberately EXCLUDED — the world hook owns those,
# and re-registering InteractionComplete here would double every act. Members are named directly
# from the target-build TestEvent DynamicEnum; if any required member is absent, the complete bus is
# invalid for that zone and no partial subscription remains. This is a salience filter over the
# game's OWN vocabulary, not an invented catalogue.
SALIENCE_EVENTS = (
    "BuffBeganEvent", "BuffEndedEvent", "MoodChange",
    "SkillValueChange", "SkillLevelChange", "TraitAddEvent", "TraitRemoveEvent",
    "RelationshipChanged", "AddRelationshipBit", "RemoveRelationshipBit",
    "CareerEvent", "CareerPromoted", "WorkdayComplete", "WorkdayStart",
    "WhimCompleted", "AspirationChanged", "MilestoneCompleted", "MainSituationGoalComplete",
    "SituationStarted", "SituationEnded", "FestivalStarted",
    "ReadyToAge", "AgedUp", "SimDeathTypeSet", "OffspringCreated", "HouseholdChanged",
    "ItemCrafted", "OnInventoryChanged", "BillsDelivered", "SimoleonsEarned", "BucksEarned",
    "ObjectStateChange", "StatValueUpdate", "UtilityStatusChanged", "LoudNoise",
    "SeasonChanged", "SeasonChangedNoSim",
)

_STATE_LOCK = threading.Lock()
_registration = [None]       # (zone_generation, manager, sink, tuple(members))
_health = {
    "zone_generation": None,
    "installed": False,
    "healthy": False,
    "required_members": list(SALIENCE_EVENTS),
    "registered_members": [],
    "missing_members": [],
    "counters": {"handled": 0, "emitted": 0, "filtered": 0},
    "errors": [],
}

# Brief cache of the driven household's sim ids. The manager dispatches EVERY zone event to us (most
# for Sims we don't drive), so membership is checked on every event — walking the household each time
# would be the real per-tick cost at a party. The household changes rarely; a 1s cache is plenty.
_DRIVEN_TTL_S = 1.0
_driven_cache = {"ts": 0.0, "ids": None}
_UNSERIALIZABLE = object()


def _fresh_health(zone_generation):
    return {
        "zone_generation": zone_generation,
        "installed": False,
        "healthy": False,
        "required_members": list(SALIENCE_EVENTS),
        "registered_members": [],
        "missing_members": [],
        "counters": {"handled": 0, "emitted": 0, "filtered": 0},
        "errors": [],
    }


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
        _health["healthy"] = False
        _health["errors"].append(detail)
        del _health["errors"][:-8]


def health(zone_generation=None):
    """JSON-safe current state-bus health, fenced to one zone generation."""
    with _STATE_LOCK:
        snapshot = {
            "zone_generation": _health["zone_generation"],
            "installed": bool(_health["installed"]),
            "healthy": bool(_health["healthy"]),
            "required_members": list(_health["required_members"]),
            "registered_members": list(_health["registered_members"]),
            "missing_members": list(_health["missing_members"]),
            "counters": dict(_health["counters"]),
            "errors": [dict(item) for item in _health["errors"]],
        }
    if zone_generation is not None and snapshot["zone_generation"] != zone_generation:
        return {
            "zone_generation": zone_generation,
            "installed": False,
            "healthy": False,
            "required_members": list(SALIENCE_EVENTS),
            "registered_members": [],
            "missing_members": list(SALIENCE_EVENTS),
            "counters": {"handled": 0, "emitted": 0, "filtered": 0},
            "errors": [{
                "stage": "generation_fence",
                "message": "state bus health belongs to zone generation %s" % (
                    snapshot["zone_generation"],
                ),
            }],
        }
    return snapshot


def _is_driven(sim_info):
    """Membership in the driven household, cached briefly. Falls back to a live check if the id set
    cannot be built. Runs on the sim thread, so no lock is needed."""
    try:
        now = time.time()
    except Exception:
        now = 0.0
    c = _driven_cache
    if c["ids"] is None or now - c["ts"] > _DRIVEN_TTL_S:
        try:
            c["ids"] = set(getattr(s, "sim_id", None) for s in (event_hooks.driven() or []))
            c["ts"] = now
        except Exception:
            c["ids"] = None
    if c["ids"] is None:
        try:
            return sim_info in (event_hooks.driven() or [])
        except Exception:
            return False
    return getattr(sim_info, "sim_id", None) in c["ids"]


def _event_type_string(event):
    """The game's enum member name, mechanically snake-cased — dynamic, no hand-maintained map.
    BuffBeganEvent -> buff_began ; MoodChange -> mood_change ; CareerPromoted -> career_promoted."""
    name = event.name
    if not isinstance(name, str) or not name:
        raise ValueError("TestEvent member has no name")
    name = re.sub(r"Event$", "", name)                      # drop the redundant suffix
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)     # CamelCase -> Camel_Case
    return name.lower()


def _wire_value(value, depth=0):
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if depth >= 2:
        return _UNSERIALIZABLE
    if isinstance(value, dict):
        out = {}
        for key, child in list(value.items())[:12]:
            encoded = _wire_value(child, depth + 1)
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
    ident = getattr(value, "sim_id", None) or getattr(value, "id", None)
    if isinstance(ident, (str, int)):
        return ident
    return _UNSERIALIZABLE


def _translate(event, resolver):
    """(type, payload) for one game event. Type is the mechanical enum-name transform. Payload is
    deliberately bounded — safe event kwargs carry useful detail while RIGHT NOW remains the
    authoritative full state —
    so we never guess per-event resolver keys (which are UNVERIFIED and vary by TestEvent)."""
    payload = {}
    # DataResolver keeps the event's actual arguments in this exact field.
    for key, value in list(resolver.event_kwargs.items())[:12]:
        encoded = _wire_value(value)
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


class _EventSink(object):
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
            if not _is_driven(sim_info):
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


def _registered_names(manager, sink, members):
    names = []
    for index, name in enumerate(SALIENCE_EVENTS):
        member = members[index]
        if manager.is_registered_for_event(sink, member):
            names.append(name)
    return names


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
    if zone_generation is None:
        zone_generation = game_thread.generation()
    if zone_generation is None:
        _begin_health(None)
        _record_error(None, "install", "no active zone generation")
        _log.warning("[Sims4AI] game_events: cannot install without an active zone generation")
        return False

    existing = _registration[0]
    if existing is not None and existing[0] == zone_generation:
        return health(zone_generation)["healthy"]
    if existing is not None:
        teardown(existing[0])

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

    missing = [name for name in SALIENCE_EVENTS if not hasattr(TestEvent, name)]
    if missing:
        with _STATE_LOCK:
            if _health_matches(zone_generation):
                _health["missing_members"] = list(missing)
        for name in missing:
            _record_error(zone_generation, "resolve_member", "required TestEvent member missing", name)
        _log.warning(
            "[Sims4AI] game_events: missing required TestEvent members: %s", ", ".join(missing),
        )
        return False

    members = tuple(getattr(TestEvent, name) for name in SALIENCE_EVENTS)
    sink = _EventSink(zone_generation)
    try:
        # Canonical EA EventManagerService contract. There are no aliases, reflective method
        # probes, or single-event fallbacks: a target build without this exact contract is invalid.
        em.register(sink, members)
    except Exception as e:
        partial_names = []
        try:
            partial_names = _registered_names(em, sink, members)
        except Exception as inspect_error:
            _record_error(zone_generation, "verify_partial_registration", inspect_error)
        partial_members = tuple(
            members[index]
            for index, name in enumerate(SALIENCE_EVENTS)
            if name in partial_names
        )
        # If verification itself failed, unregister the whole desired tuple. EA's canonical
        # unregister ignores members this handler does not own, so no unknown partial can remain.
        rollback_members = partial_members if partial_names else members
        _rollback(em, sink, rollback_members, zone_generation, "rollback_partial_registration")
        with _STATE_LOCK:
            if _health_matches(zone_generation):
                _health["registered_members"] = list(partial_names)
        _record_error(zone_generation, "register", e)
        _log.warning("[Sims4AI] game_events: register failed: %s", e)
        return False

    try:
        registered_names = _registered_names(em, sink, members)
    except Exception as e:
        _rollback(em, sink, members, zone_generation, "rollback_unverifiable_registration")
        _record_error(zone_generation, "verify_registration", e)
        _log.warning("[Sims4AI] game_events: could not verify registration: %s", e)
        return False

    if registered_names != list(SALIENCE_EVENTS):
        registered_set = set(registered_names)
        missing = [name for name in SALIENCE_EVENTS if name not in registered_set]
        registered_members = tuple(
            members[index]
            for index, name in enumerate(SALIENCE_EVENTS)
            if name in registered_set
        )
        _rollback(em, sink, registered_members, zone_generation, "rollback_incomplete_registration")
        with _STATE_LOCK:
            if _health_matches(zone_generation):
                _health["registered_members"] = list(registered_names)
                _health["missing_members"] = list(missing)
        for name in missing:
            _record_error(zone_generation, "verify_registration", "member was not registered", name)
        _log.warning(
            "[Sims4AI] game_events: incomplete registration; missing: %s", ", ".join(missing),
        )
        return False

    _registration[0] = (zone_generation, em, sink, members)
    with _STATE_LOCK:
        if _health_matches(zone_generation):
            _health["installed"] = True
            _health["healthy"] = True
            _health["registered_members"] = list(registered_names)
            _health["missing_members"] = []
    _log.info("[Sims4AI] game_events: subscribed to %d game events", len(members))
    return True


def teardown(zone_generation=None):
    """Unsubscribe the exact member tuple installed for this generation."""
    pair = _registration[0]
    if pair is None:
        return True
    registered_generation, em, sink, members = pair
    if zone_generation is not None and zone_generation != registered_generation:
        _log.warning(
            "[Sims4AI] game_events: ignored stale teardown for generation %s; active is %s",
            zone_generation, registered_generation,
        )
        return False
    _driven_cache["ts"] = 0.0
    _driven_cache["ids"] = None
    try:
        em.unregister(sink, members)
    except Exception as e:
        _record_error(registered_generation, "unregister", e)
        _log.warning("[Sims4AI] game_events: unregister failed: %s", e)
        return False
    _registration[0] = None
    with _STATE_LOCK:
        if _health_matches(registered_generation):
            _health["installed"] = False
            _health["healthy"] = False
            _health["registered_members"] = []
    return True


def reset_for_test():
    global _health
    _registration[0] = None
    _driven_cache["ts"] = 0.0
    _driven_cache["ids"] = None
    with _STATE_LOCK:
        _health = _fresh_health(None)
