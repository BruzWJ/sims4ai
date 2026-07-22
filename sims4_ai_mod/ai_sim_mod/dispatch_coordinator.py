# Python 3.7 stdlib only.
"""Coordinate durable tool-result ACKs with natural interaction queue drain."""

import hashlib
import json
import math
import threading
import uuid
from decimal import Decimal

from . import game_thread


_LOCK = threading.Lock()
_DISPATCHES = {}
_POLL_INTERVAL_S = 0.1


def register(dispatch_id, sim_info, label, zone_generation):
    """Register exactly one server-owned dispatch before installing its finish callback."""
    key = _dispatch_key(dispatch_id)
    if key is None or zone_generation is None:
        return False
    with _LOCK:
        if key in _DISPATCHES:
            return False
        _DISPATCHES[key] = {
            "sim_info": sim_info,
            "label": label,
            "zone_generation": zone_generation,
            "finished": False,
            "interrupted": False,
            "acknowledged": False,
            "poll_queued": False,
            "timer": None,
        }
    return True


def abandon(dispatch_id):
    """Forget a dispatch whose finishing callback could not be installed."""
    key = _dispatch_key(dispatch_id)
    if key is not None:
        _remove(key)


def finished(dispatch_id):
    """Record a verified natural finish and start observing for genuine queue drain."""
    key = _dispatch_key(dispatch_id)
    if key is None:
        return False
    with _LOCK:
        state = _current_locked(key)
        if state is None or state["interrupted"]:
            return False
        state["finished"] = True
        ready = state["acknowledged"]
    if ready:
        _queue_poll(key)
    return True


def interrupted(dispatch_id):
    """A canceled/preempted interaction is never narrated as a successful completion."""
    key = _dispatch_key(dispatch_id)
    if key is None:
        return False
    with _LOCK:
        state = _current_locked(key)
        if state is None:
            return False
        state["interrupted"] = True
        state["finished"] = False
        if state["acknowledged"]:
            _remove_locked(key)
    return True


def acknowledge(dispatch_id, has_menu=False):
    """Record a durable result receipt; a matching request id alone is not an ACK."""
    key = _dispatch_key(dispatch_id)
    if key is None:
        return False
    with _LOCK:
        state = _current_locked(key)
        if state is None:
            return False
        state["acknowledged"] = True
        if has_menu or state["interrupted"]:
            _remove_locked(key)
            return True
        ready = state["finished"]
    if ready:
        _queue_poll(key)
    return True


def acknowledge_receipt(request_id, receipt, results):
    """Acknowledge only an exact persisted settlement receipt for this result envelope."""
    if (_dispatch_key(request_id) is None or not isinstance(results, dict) or not results
            or any(_dispatch_key(key) is None for key in results)):
        return False
    if (receipt["request_id"] != request_id
            or sorted(receipt["dispatch_ids"]) != sorted(results)
            or receipt["result_fingerprint"] != result_fingerprint(results)):
        return False
    for dispatch_id, result in results.items():
        acknowledge(
            dispatch_id,
            has_menu=isinstance(result, dict) and "available_actions" in result,
        )
    return True


def _exact_id(value):
    return isinstance(value, str) and value != "" and value != "0" and value == value.strip()


def _dispatch_key(value):
    if not _exact_id(value):
        return None
    try:
        return value if str(uuid.UUID(value)) == value else None
    except (ValueError, AttributeError, TypeError):
        return None


def result_fingerprint(results):
    body = _canonical_json(results).encode("utf-8")
    return hashlib.sha256(body).hexdigest()


def _canonical_json(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if type(value) in (int, float):
        return _js_number(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        if any(not isinstance(key, str) for key in value):
            raise ValueError("result object keys must be strings")
        return "{" + ",".join(
            "%s:%s" % (
                json.dumps(key, ensure_ascii=False, separators=(",", ":")),
                _canonical_json(value[key]),
            )
            for key in _js_object_keys(value)
        ) + "}"
    raise ValueError("result envelope contains a non-JSON value")


def _js_object_keys(value):
    keys = list(value)
    indexes = sorted((int(key), key) for key in keys if _is_array_index(key))
    ordinary = sorted(
        (key for key in keys if not _is_array_index(key)),
        key=lambda key: key.encode("utf-16-be", "surrogatepass"),
    )
    return [key for _index, key in indexes] + ordinary


def _is_array_index(value):
    if value == "0":
        return True
    if not value or value[0] == "0" or not value.isdigit():
        return False
    number = int(value)
    return number < 4294967295 and str(number) == value


def _js_number(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("result envelope contains a non-finite number")
    if number == 0:
        return "0"
    raw = repr(number).lower()
    magnitude = abs(number)
    if 1e-6 <= magnitude < 1e21:
        text = format(Decimal(raw), "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    mantissa, exponent = raw.split("e")
    mantissa = mantissa.rstrip("0").rstrip(".")
    exponent_number = int(exponent)
    sign = "+" if exponent_number >= 0 else ""
    return "%se%s%s" % (mantissa, sign, exponent_number)


def _current_locked(key):
    state = _DISPATCHES.get(key)
    if state is None:
        return None
    if game_thread.generation() != state["zone_generation"]:
        _remove_locked(key)
        return None
    return state


def _queue_poll(key, delayed=False):
    with _LOCK:
        state = _current_locked(key)
        if state is None or not state["finished"] or not state["acknowledged"]:
            return False
        if state["poll_queued"] or state["timer"] is not None:
            return True
        generation = state["zone_generation"]
        if delayed:
            timer = threading.Timer(_POLL_INTERVAL_S, _timer_fire, args=(key, generation))
            timer.daemon = True
            state["timer"] = timer
            timer.start()
            return True
        state["poll_queued"] = True

    if game_thread.submit(lambda: _poll_on_sim_thread(key), generation=generation):
        return True
    retry = False
    with _LOCK:
        state = _DISPATCHES.get(key)
        if state is not None:
            state["poll_queued"] = False
            if game_thread.generation() != state["zone_generation"]:
                _remove_locked(key)
            else:
                retry = True
    if retry:
        return _queue_poll(key, delayed=True)
    return False


def _timer_fire(key, generation):
    with _LOCK:
        state = _DISPATCHES.get(key)
        if state is None or state["zone_generation"] != generation:
            return
        state["timer"] = None
    _queue_poll(key)


def _poll_on_sim_thread(key):
    with _LOCK:
        state = _current_locked(key)
        if state is None:
            return
        state["poll_queued"] = False
        if not state["finished"] or not state["acknowledged"]:
            return
        sim_info = state["sim_info"]
        generation = state["zone_generation"]
        label = state["label"]
    try:
        sim = sim_info.get_sim_instance()
        queue = getattr(sim, "queue", None) if sim is not None else None
        idle = queue is not None and getattr(queue, "running", None) is None and len(queue) == 0
    except Exception:
        idle = False
    if not idle:
        _queue_poll(key, delayed=True)
        return
    try:
        from . import event_hooks
        scheduled = event_hooks.emit_queue_idle(
            sim_info=sim_info,
            caused_by=key,
            caused_by_label=label,
        ) is True
    except Exception:
        scheduled = False
    if scheduled:
        _remove(key, generation=generation)
    else:
        _queue_poll(key, delayed=True)


def _remove(key, generation=None):
    with _LOCK:
        state = _DISPATCHES.get(key)
        if state is None or (generation is not None and state["zone_generation"] != generation):
            return False
        _remove_locked(key)
    return True


def _remove_locked(key):
    state = _DISPATCHES.pop(key, None)
    if state is not None and state["timer"] is not None:
        state["timer"].cancel()


def clear(zone_generation=None):
    """Cancel observers on teardown; stale timer jobs remain generation-fenced."""
    with _LOCK:
        keys = [
            key for key, state in _DISPATCHES.items()
            if zone_generation is None or state["zone_generation"] == zone_generation
        ]
        for key in keys:
            _remove_locked(key)


def reset_for_test():
    clear()
