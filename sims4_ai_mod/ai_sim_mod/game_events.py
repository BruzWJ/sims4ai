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
# EVERYTHING here is best-effort and getattr/try-guarded. UNVERIFIED on a live player build — the
# event-manager symbols are HIGH-confidence from two decompiles + S4CL's CommonEventRegistry, but
# were never exercised in a running game here; on any mismatch this degrades to a clean no-op and the
# world hook + heartbeat keep the mod alive exactly as before.

import logging
import re
import time

from . import event_hooks

_log = logging.getLogger("simai.game_events")

# Life-meaningful STATE events. Interactions are deliberately EXCLUDED — the world hook owns those,
# and re-registering InteractionComplete here would double every act. By NAME (TestEvent is a
# pack-dependent DynamicEnum, so absent members are skipped, not errors). This is a salience filter
# over the game's OWN vocabulary, not an invented catalogue.
SALIENCE_EVENTS = (
    "BuffBeganEvent", "BuffEndedEvent", "MoodChange",
    "SkillLevelChange", "TraitAddEvent", "TraitRemoveEvent",
    "RelationshipChanged", "AddRelationshipBit", "RemoveRelationshipBit",
    "CareerEvent", "CareerPromoted", "WorkdayComplete", "JobHeld",
    "WhimCompleted", "AspirationChanged", "MilestoneCompleted", "MainSituationGoalComplete",
    "SituationStarted", "SituationEnded", "FestivalStarted",
    "AgedUp", "SimDeathTypeSet", "OffspringCreated", "HouseholdChanged",
    "ItemCrafted", "BillsDelivered", "SimoleonsEarned",
)

_sink = [None]
_registered = [None]          # (manager, [members]) so teardown can undo exactly what install() did

# Brief cache of the driven household's sim ids. The manager dispatches EVERY zone event to us (most
# for Sims we don't drive), so membership is checked on every event — walking the household each time
# would be the real per-tick cost at a party. The household changes rarely; a 1s cache is plenty.
_DRIVEN_TTL_S = 1.0
_driven_cache = {"ts": 0.0, "ids": None}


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
    name = getattr(event, "name", None) or str(event)
    name = re.sub(r"Event$", "", name)                      # drop the redundant suffix
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)     # CamelCase -> Camel_Case
    return name.lower()


def _translate(event, resolver):
    """(type, payload) for one game event. Type is the mechanical enum-name transform. Payload is
    intentionally minimal — the wake says 'this about you changed'; RIGHT NOW carries the detail —
    so we never guess per-event resolver keys (which are UNVERIFIED and vary by TestEvent)."""
    return _event_type_string(event), None


class _EventSink(object):
    """One long-lived handler registered for every SALIENCE member. The manager registers GLOBALLY,
    so it may hand us any Sim in the zone — we keep only our driven Sims, exactly like the world hook.
    """
    def handle_event(self, sim_info, event, resolver):      # VERIFY signature on live build
        try:
            if sim_info is None or not _is_driven(sim_info):
                return
            etype, payload = _translate(event, resolver)
            # NO `now=` — emit() must stamp its debounce on the SAME wall clock every other emit path
            # uses (time.time()). Handing it a monotonic value would read as ~1.75e9 seconds in the
            # PAST and silently suppress every state event. emit()'s own per-Sim floor (8s) and
            # per-(Sim,type) debounce (30s) are the throttle — per Sim, so no source-wide cap can
            # starve a DIFFERENT Sim's event.
            event_hooks.emit(etype, payload=payload, sim_info=sim_info)
        except Exception:
            # MUST never raise on the sim thread. Belt-and-suspenders over the engine's own
            # per-handler try/except (itself UNVERIFIED on the live build).
            pass


def install():
    """Subscribe the sink to the game's event bus. MUST run on the sim thread (zone spin-up). Returns
    True if anything registered. Any failure degrades to a clean no-op — the world hook + heartbeat
    are unaffected."""
    if _sink[0] is not None:
        return True
    try:
        import services
        from event_testing import test_events               # VERIFY path on live build
    except Exception as e:
        _log.warning("[Sims4AI] game_events: event_testing unavailable: %s", e)
        return False
    try:
        em = services.get_event_manager()                   # VERIFY on live build
    except Exception as e:
        _log.warning("[Sims4AI] game_events: no event manager: %s", e)
        return False
    if em is None:
        return False

    test_event = getattr(test_events, "TestEvent", None)
    if test_event is None:
        return False
    members = []
    for name in SALIENCE_EVENTS:
        member = getattr(test_event, name, None)            # DynamicEnum: absent on this build -> skip
        if member is not None:
            members.append(member)
    if not members:
        return False

    sink = _EventSink()
    registered = []
    reg_one = getattr(em, "register_single_event", None)
    reg_many = getattr(em, "register", None)
    try:
        if reg_one is not None:
            for member in members:
                try:
                    reg_one(sink, member)
                    registered.append(member)
                except Exception:
                    continue
        elif reg_many is not None:
            reg_many(sink, members)                         # EA's list form
            registered = list(members)
        else:
            return False
    except Exception as e:
        _log.warning("[Sims4AI] game_events: register failed: %s", e)
        return False

    if not registered:
        return False
    _sink[0] = sink
    _registered[0] = (em, registered)
    _log.info("[Sims4AI] game_events: subscribed to %d game events", len(registered))
    return True


def teardown():
    """Unsubscribe on zone teardown. Harmless if the manager already dropped its map."""
    pair = _registered[0]
    _registered[0] = None
    sink = _sink[0]
    _sink[0] = None
    if pair is None or sink is None:
        return
    em, members = pair
    try:
        unreg = getattr(em, "unregister", None)
        if unreg is not None:
            try:
                unreg(sink, members)                        # list form
            except Exception:
                unreg_one = getattr(em, "unregister_single_event", None)
                if unreg_one is not None:
                    for member in members:
                        try:
                            unreg_one(sink, member)
                        except Exception:
                            continue
    except Exception as e:
        _log.warning("[Sims4AI] game_events: teardown skipped: %s", e)


def reset_for_test():
    _sink[0] = None
    _registered[0] = None
    _driven_cache["ts"] = 0.0
    _driven_cache["ids"] = None
