# Python 3.7 stdlib only.
# Installs the game hook that DRIVES the LLM and emits events to the server. The event stream is
# the primary driver of autonomous living; a low-frequency heartbeat (heartbeat.py) is a backstop.
#
# Event types are NEVER enumerated here. They are derived from the affordance that occurred, by
# `available_actions.describe` — the same function that names the actions the agent may take. So
# what the Sim can do and what the Sim notices are one vocabulary, produced by one piece of code.
#
# Routine emission is debounced per Sim and per dynamic event type; urgent events and the
# queue-idle consequence bypass that pacing. Zone teardown suppresses emission immediately.
# Returned tool calls are executed via tool_executor, which marshals game-state mutations onto
# the simulation thread.

import logging
import threading
import time
import uuid

from . import available_actions, game_thread, http_client, sim_context, tool_executor
from . import injector as _injector

_log = logging.getLogger("sims4ai.event_hooks")

# There is NO table of known event types, deliberately. Event types are whatever the game gives us
# — a buff's name, an interaction's name, a life-state change — exactly as the action space is
# whatever affordances the game currently offers, never a hard-coded tool list. A table here would
# be a second place to enumerate the world, and it would silently rank an unlisted event as less
# important than a listed one.
#
# The table this replaced also held three types (`need_critical`, `woke_up`, `arrived`) that no
# code ever emitted: enumerating types by hand had produced a list describing a game the mod could
# not actually observe.
#
# Debouncing is still PER TYPE — `_last_emit_by_type` is keyed dynamically by whatever type string
# arrives, so a new event type debounces correctly the first time it is ever seen, with no
# registration step. Pacing is PER SIM, never global. Every Sim the server is running lives at the
# researcher happens to be looking at it — selection is a camera, not a life-support switch. A
# global floor would have made the household take turns: with four Sims, one emitting would block
# the other three, and an identical event on a DIFFERENT Sim would be suppressed as a duplicate of
# something that never happened to it.
_PER_SIM_FLOOR_S = 8.0
# How far away something can happen and still be noticed, in metres. A Sim cannot react to a
# conversation two houses over, and enumeration reaches every Sim in the zone.
_NOTICE_RADIUS_M = 12.0
_DEFAULT_MIN_INTERVAL_S = 30.0

_LOCK = threading.Lock()
_SUPPRESSED = False
_INSTALLED = False
_INSTALL_ERRORS = []
# Keyed (sim_id, event_type) so two Sims never debounce each other.
_last_emit_by_type = {}
_last_emit_by_sim = {}

# Injected by main.configure_event_hooks(...): providers that read live game state.
_driven_sims = [None]  # callable() -> [sim_info] — every Sim this install may live
_scope_of = [None]     # callable(sim_info) -> scope dict
_context_of = [None]   # callable(sim_info) -> sim_context dict
_health_of = [None]    # callable(zone_generation) -> JSON-safe mod health dict


def _record_hook_error(message):
    with _LOCK:
        _INSTALL_ERRORS.append(str(message))
        del _INSTALL_ERRORS[:-8]

def configure(scope_of=None, context_of=None, driven_sims=None, health_of=None):
    if driven_sims is not None:
        _driven_sims[0] = driven_sims
    if scope_of is not None:
        _scope_of[0] = scope_of
    if context_of is not None:
        _context_of[0] = context_of
    if health_of is not None:
        _health_of[0] = health_of


def set_suppressed(flag):
    global _SUPPRESSED
    _SUPPRESSED = bool(flag)


def is_suppressed():
    return _SUPPRESSED


def driven():
    """Every Sim this install may live, selected or not.

    Selection is an OBSERVATION concept: it decides which Sim the researcher is watching and
    nothing else. A Sim the server has started must live at the same rate whether or not the
    camera happens to be on it — otherwise "is this model living well" silently becomes "was the
    human looking at it", and the record cannot tell the difference.

    An unreadable roster means no driven Sims; selection never becomes an autonomy fallback.
    """
    if _driven_sims[0] is not None:
        try:
            out = [s for s in (_driven_sims[0]() or []) if s is not None]
            return out
        except Exception as e:
            _log.warning("[Sims4AI] driven-sims read failed: %s", e)
    return []


def _min_interval(etype):
    # Same floor for every type. An event the mod has never seen before is throttled exactly like
    # one it has, which is the point: nothing needs registering to behave correctly.
    return _DEFAULT_MIN_INTERVAL_S


def _sim_key(sim_info):
    try:
        return sim_context.wire_sim_id(sim_info)
    except Exception:
        return None


def _should_emit(etype, now, sim_key="?", urgent=False):
    if _SUPPRESSED:
        return False
    if urgent or etype == "queue_idle":
        return True
    # NO global gap here. Pacing is per-Sim; a global minimum gap makes the household take turns,
    # and it also blocked `emit_all`, whose N emits share one timestamp by construction. Flood
    # protection lives at the world hook instead (`_hook_allowed`), which is where the unbounded
    # burst actually originates.
    s = _last_emit_by_sim.get(sim_key)
    if s is not None and now - s < _PER_SIM_FLOOR_S:
        return False
    last = _last_emit_by_type.get((sim_key, etype))
    if last is not None and now - last < _min_interval(etype):
        return False
    return True


def _mark_emitted(etype, now, sim_key="?"):
    _last_emit_by_sim[sim_key] = now
    _last_emit_by_type[(sim_key, etype)] = now


def _build_event(
        etype, payload, scope, ctx, snapshot, mod_health, urgent=False,
        dedupe_key=None):
    world = ctx["world"]
    details = dict(payload or {})
    if urgent:
        # Urgency is established beside the live game event (direct address/emergency), not
        # reconstructed later from an English affordance label.
        details["urgent"] = True
    body = {
        "event_id": str(uuid.uuid4()),
        "type": etype,
        "scope": scope,
        "ts": time.time(),
        "game_time": {
            "sim_day": world["day"],
            "sim_hour": (
                None if world["sim_time"] is None
                else int(world["sim_time"].split(":", 1)[0])
            ),
            "abs_ticks": world["abs_ticks"],
        },
        "on_lot": ctx["on_lot"],
        "game_speed": world["game_speed"],
        "payload": details,
        "sim_context": ctx,
        "available_actions": snapshot["available_actions"],
        "available_actions_health": dict(snapshot["available_actions_health"]),
    }
    if dedupe_key:
        body["dedupe_key"] = dedupe_key
    body["mod_health"] = mod_health
    return body


def _unavailable_mod_health(zone_generation, message):
    """Canonical unhealthy wire shape used when the lifecycle health reader itself fails."""
    zone_generation = zone_generation if isinstance(zone_generation, int) else 0
    error = str(message)
    simple = {"installed": False, "healthy": False, "errors": [error]}
    return {
        "zone_generation": zone_generation,
        "active": False,
        "healthy": False,
        "components": {
            "world_hook": dict(simple),
            "state_bus": {
                "zone_generation": zone_generation,
                "installed": False,
                "healthy": False,
                "required_members": [],
                "registered_members": [],
                "missing_members": [],
                "counters": {"handled": 0, "emitted": 0, "filtered": 0},
                "errors": [{"stage": "health_snapshot", "message": error}],
            },
            "heartbeat": dict(simple),
        },
        "player_identity": {
            "healthy": False,
            "source": None,
            "path": "",
            "error": error,
        },
        "errors": [{"stage": "health_snapshot", "message": error}],
    }


def _health_snapshot(zone_generation):
    """Read local health on the simulation thread without making health a new failure mode."""
    provider = _health_of[0]
    if provider is None:
        return _unavailable_mod_health(zone_generation, "health provider unavailable")
    try:
        return provider(zone_generation)
    except Exception as e:
        _log.warning("[Sims4AI] local health snapshot failed: %s", e)
        return _unavailable_mod_health(zone_generation, e)


def emit(etype, payload=None, sim_info=None, now=None, urgent=False, dedupe_key=None):
    """Emit an event to the control plane if debounce/suppression allow. Returns True if sent.
    Non-blocking: the POST + any returned actions run on a background thread."""
    now = time.time() if now is None else now
    # Resolve the Sim FIRST — the debounce is keyed by it, so deciding before we know who this is
    # would put every Sim in the household into one shared bucket.
    if sim_info is None:
        return False
    zone_generation = game_thread.generation()
    if zone_generation is None:
        return False
    key = _sim_key(sim_info)
    if key is None:
        return False
    with _LOCK:
        if not _should_emit(etype, now, key, urgent):
            return False
        _mark_emitted(etype, now, key)
    ok, captured = game_thread.run_on_sim_thread_sync(
        lambda: (
            _scope_of[0](sim_info) if _scope_of[0] else {},
            _context_of[0](sim_info) if _context_of[0] else {},
            available_actions.snapshot(sim_info),
            _health_snapshot(zone_generation),
        ),
        timeout=8.0,
        generation=zone_generation,
    )
    if not ok:
        return False
    scope, ctx, snapshot, mod_health = captured
    # A missing verified perception API is not an empty state. Do not ask the model to act on a
    # fabricated empty motive projection; lifecycle health keeps the failure visible to ai.status.
    if not sim_context.contract_healthy("motives"):
        return False
    if game_thread.generation() != zone_generation:
        return False
    try:
        body = _build_event(
            etype, payload, scope, ctx, snapshot, mod_health, urgent=urgent,
            dedupe_key=dedupe_key,
        )
    except (KeyError, TypeError, ValueError) as e:
        _log.warning("[Sims4AI] exact event snapshot unavailable: %s", e)
        return False
    t = threading.Thread(
        target=_emit_worker, args=(etype, body, sim_info, zone_generation)
    )
    t.daemon = True
    t.start()
    return True


def _emit_worker(etype, body, sim_info, zone_generation=None):
    try:
        if (zone_generation is not None
                and game_thread.generation() != zone_generation):
            return
        resp = http_client.post_event(body)
        tool_executor.run_response_loop(
            resp, body["event_id"], sim_info=sim_info, generation=zone_generation,
        )
    except http_client.ControlPlaneClientError as e:
        _log.warning("[Sims4AI] emit(%s) transport error: %s", etype, e)
    except Exception as e:
        _log.warning("[Sims4AI] emit(%s) failed: %s", etype, e)


# ── Hook: anything happening near our Sim ───────────────────────────────────
def install():
    """Install the process-wide world hook and retain concrete installation errors for health."""
    global _INSTALLED
    with _LOCK:
        if _INSTALLED:
            return True
        try:
            from interactions.aop import AffordanceObjectPair
        except Exception as e:
            message = "cannot import AffordanceObjectPair: %s" % e
            _INSTALL_ERRORS.append(message)
            _log.warning("[Sims4AI] world hook: %s", message)
            return False
        try:
            @_injector.inject_to(AffordanceObjectPair, "execute_interaction")
            def _world_watch(original, interaction):
                result = original(interaction)
                if result:
                    try:
                        _notice_interaction(interaction)
                    except Exception as e:
                        # Perception must never break the interaction, but a broken world hook
                        # must become visible in the same operational health stream as the bus.
                        _record_hook_error("handler failed: %s" % e)
                        _log.warning("[Sims4AI] world hook handler failed: %s", e)
                return result

            _INSTALLED = True
            del _INSTALL_ERRORS[:]
            return True
        except Exception as e:
            message = "installation failed: %s" % e
            _INSTALL_ERRORS.append(message)
            _log.warning("[Sims4AI] world hook: %s", message)
            return False


def installation_health():
    with _LOCK:
        return {
            "installed": bool(_INSTALLED),
            "healthy": bool(_INSTALLED) and not _INSTALL_ERRORS,
            "errors": list(_INSTALL_ERRORS[-8:]),
        }


def _notice_interaction(interaction):
    """Every interaction the game executes, whoever initiated it.

    THE HOOK POINT MATTERS. This used to be injected on `Sim.push_super_affordance`, which looked
    like the universal entry point and is not: the engine's own autonomy never goes through it —
    it calls `AffordanceObjectPair.execute_interaction()` directly. So the mod saw only what it and
    the player pushed, and was blind to every autonomously-chosen interaction in the zone. A Sim
    could be surrounded by activity and perceive silence.

    Hooking the AOP fixes perception and buys ATTRIBUTION in the same move: the interaction carries
    its own source, so `is_autonomous` distinguishes an action the engine chose from one our model
    chose. Without that the record cannot separate the two, and behaviour the game produced would
    be read as the model's.
    """
    sim = interaction.sim
    affordance = interaction.affordance
    _notice(
        sim, affordance, interaction.target,
        autonomous=bool(interaction.is_autonomous),
    )


def _notice(actor_sim, affordance, target, autonomous=False):
    """Something happened nearby. Describe it with the SAME code that builds the action menu.

    This hook sees every affordance every Sim pushes, which is the whole world happening. It used
    to throw nearly all of it away: it kept only interactions aimed AT our Sim whose class had
    "Social" in its MRO, and emitted one hard-coded type, `social_incoming`. So the Sim could
    notice being spoken to and nothing else — not a friend arriving and doing something, not a baby
    being tended, not someone getting into the pool.

    There is no catalogue of event types here and there must never be one. The type is derived from
    the affordance itself via `available_actions.describe`, the same function that names the actions
    the agent may take, so an interaction from a pack this mod has never heard of produces a
    correctly-named event the first time it occurs. A hand-maintained list would silently rank
    whatever it omitted as unimportant — which is how three types ended up in a throttle table
    with no emitter at all.
    """
    watchers = driven()
    if not watchers:
        return

    what = None
    for info in watchers:
        try:
            our_sim = info.get_sim_instance()
        except Exception:
            our_sim = None
        # Not spawned in this zone — at work, on another lot. It has a SimInfo but cannot see.
        if our_sim is None:
            continue

        # A Sim's own action is not news to it. It already knows what it chose, and the server
        # records that on the decision which caused it. It IS news to everyone else in the room,
        # which is why this skips one watcher rather than returning.
        if actor_sim is our_sim and not autonomous:
            continue

        # Enumeration reaches every Sim in the zone; a Sim cannot notice something happening in a
        # house it is not in.
        if not _nearby(actor_sim, our_sim):
            continue

        # Described once and shared: the derivation reads tuning off the affordance and would
        # otherwise repeat per watcher for an identical result.
        if what is None:
            what = _describe(affordance, target)
            if what is None:
                return

        direct = target is our_sim
        urgent = direct or any(word in (what["label"] + " " + what["category"]).lower()
                               for word in ("fire", "emergency", "drown", "starv", "death"))
        emit(
            what["id"],
            payload={
                # The same descriptor the agent sees in its action menu, so a thing it witnessed
                # and a thing it may do are recognisably the one thing.
                "what": what["label"],
                "category": what["category"],
                "actor": _actor(actor_sim.sim_info),
                "to_me": direct,
                "target": what["target"],
                # Who decided this: the game's autonomy, or somebody (us, or the player). Recorded
                # so the research record can separate what a model chose from what the engine did
                # while the model was thinking.
                "autonomous": autonomous,
            },
            sim_info=info,
            urgent=urgent,
        )


def _describe(affordance, target):
    """Delegate to the action-menu derivation — the same function `snapshot()` uses."""
    try:
        return available_actions.describe(affordance, target)
    except Exception:
        return None


def _nearby(a, b):
    """Same lot. Cheap and defensive — this runs on the sim thread for every affordance push in the
    zone, so it must never be more than a couple of attribute reads."""
    try:
        la = getattr(a, "level", None)
        lb = getattr(b, "level", None)
        if la is not None and lb is not None and la != lb:
            return False
        pa = getattr(a, "position", None)
        pb = getattr(b, "position", None)
        if pa is None or pb is None:
            return True                      # cannot tell — do not silence the world
        dx = float(pa.x) - float(pb.x)
        dz = float(pa.z) - float(pb.z)
        return (dx * dx + dz * dz) <= (_NOTICE_RADIUS_M * _NOTICE_RADIUS_M)
    except Exception:
        return True


def _full_name(sim_info):
    if sim_info is None:
        return "someone"
    return ("%s %s" % (getattr(sim_info, "first_name", ""), getattr(sim_info, "last_name", ""))).strip() or "someone"


def _actor(sim_info):
    """Canonical actor attribution shared by autonomous and directed world acts."""
    try:
        sim_id = sim_context.wire_sim_id(sim_info)
    except (TypeError, ValueError):
        sim_id = None
    return {
        "sim_id": sim_id,
        "name": _full_name(sim_info),
    }


def emit_all(etype, payload=None, now=None, urgent=False):
    """Emit this event once for EVERY Sim this install may live.

    For events belonging to no particular Sim — the heartbeat. Those used to
    call `emit()` with no `sim_info`, which falls back to the SELECTED Sim, so only the Sim the
    researcher happened to be watching got a liveness ping. An unselected Sim alone in a room
    received nothing and simply stood still, which in the record is indistinguishable from a model
    choosing to do nothing, for hours.

    Each Sim is debounced independently, so a household does not take turns.
    """
    sent = 0
    for info in driven():
        try:
            if emit(etype, payload=payload, sim_info=info, now=now, urgent=urgent):
                sent += 1
        except Exception as e:
            # One Sim failing must not cost the rest of the household its heartbeat.
            _log.warning("[Sims4AI] emit_all(%s) failed for one Sim: %s", etype, e)
    return sent


def emit_queue_idle(sim_info=None, caused_by=None, caused_by_label=None):
    """Called by the finishing-callback on our own pushes (NATURAL finish -> Sim idle).

    `sim_info` is the Sim whose queue emptied and is always supplied by that callback. The fallback
    inside `emit()` would otherwise attribute one Sim's idleness to whichever Sim the researcher
    happened to be watching. `caused_by` is the unique server dispatch id that just finished, so
    this idle is both the causal CONSEQUENCE of that action and independently deduplicable.
    """
    if not caused_by:
        return False
    payload = {"caused_by": caused_by, "caused_by_label": caused_by_label}
    return emit(
        "queue_idle",
        payload=payload,
        sim_info=sim_info,
        urgent=True,
        dedupe_key="queue_idle:%s" % caused_by,
    )


def reset_for_test():
    global _INSTALLED, _SUPPRESSED
    with _LOCK:
        _INSTALLED = False
        _SUPPRESSED = False
        _last_emit_by_type.clear()
        # Must clear EVERY debounce store. Missing one leaks state between tests, and the symptom
        # is a first-call-in-a-test that returns False for no visible reason.
        _last_emit_by_sim.clear()
        del _INSTALL_ERRORS[:]


def clear_runtime_state():
    """Forget zone-local pacing/health without uninstalling the process-wide method injection."""
    with _LOCK:
        _last_emit_by_type.clear()
        _last_emit_by_sim.clear()
        del _INSTALL_ERRORS[:]
