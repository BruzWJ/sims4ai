# Python 3.7 stdlib only. Canonical local projection of the server-owned enabled roster.

import threading

from . import sim_context, wire

_LOCK = threading.Lock()
_ENABLED = set()
_CONTROL_EPOCHS = {}


def replace_from_household_response(response):
    if (not isinstance(response, dict) or set(response) != {"player_id", "sims"}
            or not isinstance(response["player_id"], str)
            or not wire.is_player_id(response["player_id"])
            or not isinstance(response["sims"], list)):
        raise ValueError("invalid household response")
    enabled = set()
    seen = set()
    for row in response["sims"]:
        if (not isinstance(row, dict)
                or set(row) != {"sim_id", "status", "control_epoch"}
                or not wire.is_sim_id(row["sim_id"])
                or row["status"] not in ("unconfigured", "paused", "enabled")
                or type(row["control_epoch"]) is not int
                or row["control_epoch"] < 0
                or row["sim_id"] in seen):
            raise ValueError("invalid household Sim status")
        seen.add(row["sim_id"])
        if row["status"] == "enabled":
            enabled.add(row["sim_id"])
    with _LOCK:
        _ENABLED.clear()
        _ENABLED.update(enabled)
        _CONTROL_EPOCHS.clear()
        _CONTROL_EPOCHS.update(
            (row["sim_id"], row["control_epoch"]) for row in response["sims"]
        )


def infos(roster):
    with _LOCK:
        enabled = set(_ENABLED)
    return [sim_info for sim_info in roster if sim_context.wire_sim_id(sim_info) in enabled]


def contains(sim_info):
    try:
        sim_id = sim_context.wire_sim_id(sim_info)
    except (TypeError, ValueError):
        return False
    with _LOCK:
        return sim_id in _ENABLED


def control_epoch(sim_info):
    """Return the server-owned epoch captured by the latest household projection."""
    sim_id = sim_context.wire_sim_id(sim_info)
    with _LOCK:
        epoch = _CONTROL_EPOCHS.get(sim_id)
    if type(epoch) is not int or epoch < 0:
        raise ValueError("Sim has no current control epoch")
    return epoch


def is_current(sim_info, epoch):
    """Fence a response against both enabled status and the current execution epoch."""
    if type(epoch) is not int or epoch < 0:
        return False
    try:
        sim_id = sim_context.wire_sim_id(sim_info)
    except (TypeError, ValueError):
        return False
    with _LOCK:
        return sim_id in _ENABLED and _CONTROL_EPOCHS.get(sim_id) == epoch


def clear():
    with _LOCK:
        _ENABLED.clear()
        _CONTROL_EPOCHS.clear()
