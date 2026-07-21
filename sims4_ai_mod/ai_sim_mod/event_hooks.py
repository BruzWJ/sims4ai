# Python 3.7 stdlib only.
# Installs the game hook that DRIVES the LLM and emits events to the server. The event stream is
# the primary driver of autonomous living; a low-frequency heartbeat (heartbeat.py) is a backstop.
#
# Event types are NEVER enumerated here. They are derived from the affordance that occurred, by
# `available_actions.describe` — the same function that names the actions the agent may take. So
# what the Sim can do and what the Sim notices are one vocabulary, produced by one piece of code.
#
# Emission is debounced (a global floor + per-type min-interval) and can be suppressed
# instantly by the mod-side kill switch (`ai.live off`) — so turning living off stops
# emission even if the sidecar is wedged. Returned tool_calls are executed via
# tool_executor (which marshals game-state mutations onto the sim thread).

import logging
import threading
import time
import uuid

from . import available_actions, http_client, tool_executor
from . import injector as _injector

_log = logging.getLogger("simai.event_hooks")

# Debounce: a global floor between ANY two emissions + a per-type minimum interval.
#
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
# registration step.
# PER SIM, not global. Every Sim the server is running lives at the same rate whether or not the
# researcher happens to be looking at it — selection is a camera, not a life-support switch. A
# global floor would have made the household take turns: with four Sims, one emitting would block
# the other three, and an identical event on a DIFFERENT Sim would be suppressed as a duplicate of
# something that never happened to it.
#
# A global floor survives underneath purely as flood protection: the world hook fires on the
# simulation thread for every affordance push in the zone, and a party must not turn into hundreds
# of HTTP requests. That is a different concern from pacing, which is per-Sim and now also
# configurable server-side as `min_response_interval_s`.
#
# It is deliberately far below the per-Sim floor. Anything close to it shapes behaviour rather than
# just capping bursts: at a 1-second global floor an eight-Sim household is back to taking turns,
# because the per-Sim floor already limits each Sim to roughly 7 events a minute and eight of those
# interleave to about one a second. 0.25s allows a short burst and still caps a pathological zone
# at four requests a second.
_EMIT_FLOOR_S = 0.25
_PER_SIM_FLOOR_S = 8.0
# How far away something can happen and still be noticed, in metres. A Sim cannot react to a
# conversation two houses over, and enumeration reaches every Sim in the zone.
_NOTICE_RADIUS_M = 12.0
_DEFAULT_MIN_INTERVAL_S = 30.0

_LOCK = threading.Lock()
_SUPPRESSED = False
_INSTALLED = False
_last_hook_at = [0.0]
# Keyed (sim_id, event_type) so two Sims never debounce each other.
_last_emit_by_type = {}
_last_emit_by_sim = {}

# Injected by main.configure_event_hooks(...): providers that read live game state.
_active_sim = [None]   # callable() -> sim_info or None (the SELECTED Sim: observation only)
_driven_sims = [None]  # callable() -> [sim_info] — every Sim this install may live
_scope_of = [None]     # callable(sim_info) -> scope dict
_context_of = [None]   # callable(sim_info) -> sim_context dict

# Marks interactions WE pushed, so the world hook does not report the Sim's own actions back to
# it as things it noticed happening.
_INTERNAL_PUSH = threading.local()


def configure(active_sim=None, scope_of=None, context_of=None, driven_sims=None):
    if active_sim is not None:
        _active_sim[0] = active_sim
    if driven_sims is not None:
        _driven_sims[0] = driven_sims
    if scope_of is not None:
        _scope_of[0] = scope_of
    if context_of is not None:
        _context_of[0] = context_of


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

    Falls back to the selected Sim alone, so an install whose household could not be read keeps
    working on one Sim rather than going dark.
    """
    if _driven_sims[0] is not None:
        try:
            out = [s for s in (_driven_sims[0]() or []) if s is not None]
            if out:
                return out
        except Exception as e:
            _log.warning("[Sims4AI] driven-sims read failed: %s", e)
    try:
        one = _active_sim[0]() if _active_sim[0] else None
        return [one] if one is not None else []
    except Exception:
        return []


def _min_interval(etype):
    # Same floor for every type. An event the mod has never seen before is throttled exactly like
    # one it has, which is the point: nothing needs registering to behave correctly.
    return _DEFAULT_MIN_INTERVAL_S


def _sim_key(sim_info):
    try:
        return str(getattr(sim_info, "sim_id", "?"))
    except Exception:
        return "?"


def _should_emit(etype, now, sim_key="?"):
    if _SUPPRESSED:
        return False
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


def _hour_of(world):
    st = world.get("sim_time") if isinstance(world, dict) else None
    if st and ":" in st:
        try:
            return int(st.split(":")[0])
        except (ValueError, IndexError):
            return None
    return None


def _build_event(etype, payload, scope, ctx, avail=None):
    world = ctx.get("world", {}) if isinstance(ctx, dict) else {}
    return {
        "event_id": uuid.uuid4().hex,
        "type": etype,
        "scope": scope,
        "ts": time.time(),
        "game_time": {
            "sim_day": world.get("day"),
            "sim_hour": _hour_of(world),
            "abs_ticks": world.get("abs_ticks"),
        },
        "on_lot": ctx.get("on_lot", True) if isinstance(ctx, dict) else True,
        "game_speed": world.get("game_speed", 1) if isinstance(world, dict) else 1,
        "payload": payload or {},
        "sim_context": ctx or {},
        "available_actions": avail or [],
    }


def emit(etype, payload=None, sim_info=None, now=None):
    """Emit an event to the sidecar if debounce/suppression allow. Returns True if sent.
    Non-blocking: the POST + any returned actions run on a background thread."""
    now = time.time() if now is None else now
    # Resolve the Sim FIRST — the debounce is keyed by it, so deciding before we know who this is
    # would put every Sim in the household into one shared bucket.
    if sim_info is None and _active_sim[0] is not None:
        try:
            sim_info = _active_sim[0]()
        except Exception:
            sim_info = None
    if sim_info is None:
        return False
    key = _sim_key(sim_info)
    with _LOCK:
        if not _should_emit(etype, now, key):
            return False
        _mark_emitted(etype, now, key)
    t = threading.Thread(target=_emit_worker, args=(etype, payload or {}, sim_info))
    t.daemon = True
    t.start()
    return True


def _emit_worker(etype, payload, sim_info):
    try:
        scope = _scope_of[0](sim_info) if _scope_of[0] else {}
        ctx = _context_of[0](sim_info) if _context_of[0] else {}
    except Exception as e:
        _log.warning("[Sims4AI] event context build failed: %s", e)
        return
    try:
        avail = available_actions.snapshot(sim_info)
    except Exception:
        avail = []
    body = _build_event(etype, payload, scope, ctx, avail)
    try:
        resp = http_client.post_event(body)
        rid = body["event_id"]
        while resp.get("tool_calls"):
            results = {}
            for tc in resp["tool_calls"]:
                results[tc["id"]] = tool_executor.execute(tc["name"], tc.get("args", {}), sim_info=sim_info)
            resp = http_client.post_tools_result({"request_id": rid, "results": results})
    except http_client.SimAIClientError as e:
        _log.warning("[Sims4AI] emit(%s) transport error: %s", etype, e)
    except Exception as e:
        _log.warning("[Sims4AI] emit(%s) failed: %s", etype, e)


# ── Hook: anything happening near our Sim ───────────────────────────────────
def install():
    """Best-effort install of the world hook. Idempotent; fails silently if the game's interaction
    classes aren't importable (the heartbeat still covers liveness)."""
    global _INSTALLED
    with _LOCK:
        if _INSTALLED:
            return True
        try:
            from interactions.aop import AffordanceObjectPair
        except Exception:
            return False
        try:
            @_injector.inject_to(AffordanceObjectPair, "execute_interaction")
            def _world_watch(original, *a, **kw):
                # PASS THROUGH VERBATIM. Never name, reorder or drop the engine's positional
                # arguments. Decompiled EA source says `execute_interaction` is a staticmethod
                # taking one argument, but that is decompiled source and not the build on any
                # given player's machine — and naming parameters is precisely what broke every
                # interaction in the game once already. This wrapper is correct whether the
                # method is `staticmethod(interaction)` or `method(self, interaction)`, and
                # survives a future EA signature change. Perception finds what it needs by
                # SHAPE, below.
                try:
                    _notice_interaction(_find_interaction(a))
                except Exception:
                    pass
                # Deliberately NOT wrapped in try/except: swallowing an engine error here would
                # turn a loud failure into interactions that silently do nothing, which is the
                # exact bug this replaces and the hardest kind to diagnose.
                return original(*a, **kw)

            _INSTALLED = True
            return True
        except Exception:
            return False


def _find_interaction(args):
    """The interaction among the engine's positional args, identified by SHAPE not by position.

    Under a staticmethod it is `args[0]`; under an instance method `args[0]` is the AffordanceObjectPair
    and the interaction is `args[1]`. An AOP carries no `.sim`, so the shape separates them with no
    guess about which calling convention the running build uses.
    """
    for a in args:
        if getattr(a, "sim", None) is not None and getattr(a, "affordance", None) is not None:
            return a
    return None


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
    if interaction is None:
        return
    sim = getattr(interaction, "sim", None)
    if sim is None:
        return
    affordance = getattr(interaction, "affordance", None)
    if affordance is None:
        return

    # ── ONLY WHAT THE WORLD DID ON ITS OWN ───────────────────────────────────
    # `is_autonomous` is true exactly when the ENGINE chose the interaction. Everything else was
    # directed by somebody, and there are only two somebodies:
    #
    #   the human, clicking     — the Sim must never learn of it. The whole point of the research
    #                             is a life the model lived; an event stream containing the
    #                             researcher's clicks is a contaminated one, and the model would
    #                             be reacting to a hand it cannot see.
    #   us, dispatching an act  — already known through the tool-result round trip. Noticing it
    #                             here as well would record every action twice, so the Sim would
    #                             remember doing everything two times over.
    #
    # One check covers both, because both arrive non-autonomous: the player's click is
    # SOURCE_PIE_MENU and our own push is SOURCE_SCRIPT_WITH_USER_INTENT (see
    # available_actions.py — chosen deliberately so the engine treats the model's decisions as
    # intentional rather than idle).
    #
    # Missing attribute means we cannot attribute it, and an unattributable interaction is
    # dropped rather than guessed. Perceiving nothing is recoverable — the heartbeat still runs.
    # Perceiving the researcher is not: it silently invalidates the run.
    if not bool(getattr(interaction, "is_autonomous", False)):
        return

    _notice(sim, affordance, getattr(interaction, "target", None), autonomous=True)


def _hook_allowed(now=None):
    """Burst cap on the WORLD HOOK, and only on it.

    This hook runs on the simulation thread for every affordance push in the zone; a party is
    thousands of them. The cap is here rather than in `emit()` because this is the only unbounded
    source — a heartbeat fan-out is bounded by household size, and gating it globally would make
    the Sims take turns for no safety benefit.

    Bailing here also skips `describe()` and the proximity walk, so a busy zone costs one clock
    read per push rather than a full evaluation.
    """
    now = time.time() if now is None else now
    with _LOCK:
        g = _last_hook_at[0]
        if g and now - g < _EMIT_FLOOR_S:
            return False
        _last_hook_at[0] = now
    return True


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
    if not _hook_allowed():
        return

    watchers = driven()
    if not watchers:
        return

    what = None
    for info in watchers:
        try:
            our_sim = info.get_sim_instance() if hasattr(info, "get_sim_instance") else None
        except Exception:
            our_sim = None
        # Not spawned in this zone — at work, on another lot. It has a SimInfo but cannot see.
        if our_sim is None:
            continue

        # A Sim's own action is not news to it. It already knows what it chose, and the server
        # records that on the decision which caused it. It IS news to everyone else in the room,
        # which is why this skips one watcher rather than returning.
        if actor_sim is our_sim:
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

        emit(
            what["id"],
            payload={
                # The same descriptor the agent sees in its action menu, so a thing it witnessed
                # and a thing it may do are recognisably the one thing.
                "what": what["label"],
                "category": what["category"],
                "who": _full_name(getattr(actor_sim, "sim_info", None)),
                "to_me": target is our_sim,
                "target": what["target"],
                # Who decided this: the game's autonomy, or somebody (us, or the player). Recorded
                # so the research record can separate what a model chose from what the engine did
                # while the model was thinking.
                "autonomous": autonomous,
            },
            sim_info=info,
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


def emit_all(etype, payload=None, now=None):
    """Emit this event once for EVERY Sim this install may live.

    For events belonging to no particular Sim — the heartbeat, a session starting. Those used to
    call `emit()` with no `sim_info`, which falls back to the SELECTED Sim, so only the Sim the
    researcher happened to be watching got a liveness ping. An unselected Sim alone in a room
    received nothing and simply stood still, which in the record is indistinguishable from a model
    choosing to do nothing, for hours.

    Each Sim is debounced independently, so a household does not take turns.
    """
    sent = 0
    for info in driven():
        try:
            if emit(etype, payload=payload, sim_info=info, now=now):
                sent += 1
        except Exception as e:
            # One Sim failing must not cost the rest of the household its heartbeat.
            _log.warning("[Sims4AI] emit_all(%s) failed for one Sim: %s", etype, e)
    return sent


def emit_queue_idle(sim_info=None, caused_by=None):
    """Called by the finishing-callback on our own pushes (NATURAL finish -> Sim idle).

    `sim_info` is the Sim whose queue emptied and is always supplied by that callback. The fallback
    inside `emit()` would otherwise attribute one Sim's idleness to whichever Sim the researcher
    happened to be watching. `caused_by` (the action id that just finished) makes this idle the
    CONSEQUENCE of that action, so the agent reads "you finished X — what now?".
    """
    payload = {"caused_by": caused_by} if caused_by else None
    return emit("queue_idle", payload=payload, sim_info=sim_info)


def reset_for_test():
    global _INSTALLED, _SUPPRESSED
    with _LOCK:
        _INSTALLED = False
        _SUPPRESSED = False
        _last_hook_at[0] = 0.0
        _last_emit_by_type.clear()
        # Must clear EVERY debounce store. Missing one leaks state between tests, and the symptom
        # is a first-call-in-a-test that returns False for no visible reason.
        _last_emit_by_sim.clear()
