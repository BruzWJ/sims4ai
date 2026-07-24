# Python 3.7 stdlib only.
"""Coordinate durable tool-result ACKs with natural interaction queue drain."""

import threading

from . import driven, game_thread, sim_context

_LOCK = threading.Lock()
_DISPATCHES = {}


def register(
        dispatch_id, sim_info, label, zone_generation, control_epoch):
    """Register exactly one server-owned dispatch before installing its finish callback."""
    sim_key = sim_context.wire_sim_id(sim_info)
    with _LOCK:
        if dispatch_id in _DISPATCHES:
            return False
        _DISPATCHES[dispatch_id] = {
            "sim_info": sim_info,
            "sim_key": sim_key,
            "label": label,
            "zone_generation": zone_generation,
            "control_epoch": control_epoch,
            "finished": False,
            "interrupted": False,
            "acknowledged": False,
            "in_flight": False,
        }
    return True


def abandon(dispatch_id):
    """Forget a dispatch whose finishing callback could not be installed."""
    with _LOCK:
        _remove_locked(dispatch_id)


def finished(dispatch_id):
    """Record a verified natural finish and start observing for genuine queue drain."""
    with _LOCK:
        state = _current_locked(dispatch_id)
        if state is None or state["interrupted"]:
            return False
        state["finished"] = True
    return True


def interrupted(dispatch_id):
    """A canceled/preempted interaction is never narrated as a successful completion."""
    with _LOCK:
        state = _current_locked(dispatch_id)
        if state is None:
            return False
        state["interrupted"] = True
        state["finished"] = False
        if state["acknowledged"]:
            _remove_locked(dispatch_id)
    return True


def acknowledge(dispatch_id, has_idle_state=False):
    """Record a durable result receipt; a matching request id alone is not an ACK."""
    with _LOCK:
        state = _current_locked(dispatch_id)
        if state is None:
            return False
        state["acknowledged"] = True
        if has_idle_state or state["interrupted"]:
            _remove_locked(dispatch_id)
            return True
    return True


def _current_locked(key):
    state = _DISPATCHES.get(key)
    if state is None:
        return None
    if (game_thread.generation() != state["zone_generation"]
            or not driven.is_current(
                state["sim_info"], state["control_epoch"],
            )):
        _remove_locked(key)
        return None
    return state


def _is_sim_head_locked(key, state):
    """The first live registration is the only completion owner for its Sim."""
    for other_key in tuple(_DISPATCHES):
        other = _current_locked(other_key)
        if other is not None and other["sim_key"] == state["sim_key"]:
            return other_key == key
    return False


def poll_on_sim_thread(zone_generation):
    """After-drain callback owned by the one generation-fenced game-thread alarm."""
    with _LOCK:
        keys = []
        for key in tuple(_DISPATCHES):
            current = _current_locked(key)
            if (current is not None
                    and current["zone_generation"] == zone_generation
                    and _is_sim_head_locked(key, current)
                    and current["finished"] and current["acknowledged"]
                    and not current["interrupted"]
                    and not current["in_flight"]):
                keys.append(key)
    for key in keys:
        _poll_one_on_sim_thread(key, zone_generation)


def _poll_one_on_sim_thread(key, zone_generation):
    with _LOCK:
        state = _current_locked(key)
        if (state is None or state["zone_generation"] != zone_generation
                or not state["finished"] or not state["acknowledged"]
                or state["interrupted"] or state["in_flight"]
                or not _is_sim_head_locked(key, state)):
            return
        sim_info = state["sim_info"]
        label = state["label"]
    if not sim_context.queue_state(sim_info)["is_idle"]:
        return
    with _LOCK:
        state = _current_locked(key)
        if (state is None or state["zone_generation"] != zone_generation
                or not state["finished"] or not state["acknowledged"]
                or state["interrupted"] or state["in_flight"]
                or not _is_sim_head_locked(key, state)):
            return
        state["in_flight"] = True
    try:
        from . import event_hooks
        scheduled = event_hooks.emit_queue_idle(
            sim_info=sim_info,
            caused_by=key,
            caused_by_label=label,
            delivered=lambda succeeded: _delivery_finished(
                key, zone_generation, succeeded,
            ),
        ) is True
    except Exception:
        scheduled = False
    if not scheduled:
        _delivery_finished(key, zone_generation, False)


def _delivery_finished(key, zone_generation, succeeded):
    with _LOCK:
        state = _current_locked(key)
        if (state is None or state["zone_generation"] != zone_generation
                or not state["in_flight"]):
            return False
        if succeeded:
            _remove_locked(key)
        else:
            state["in_flight"] = False
    return True


def _remove_locked(key):
    _DISPATCHES.pop(key, None)


def clear(zone_generation=None):
    """Forget observers on teardown; the owning pump callback is generation-fenced."""
    with _LOCK:
        keys = [
            key for key, state in _DISPATCHES.items()
            if zone_generation is None or state["zone_generation"] == zone_generation
        ]
        for key in keys:
            _remove_locked(key)
