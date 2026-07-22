# Python 3.7 stdlib only. Canonical local projection of the server-owned enabled roster.

import threading
import re

from . import sim_context

_LOCK = threading.Lock()
_ENABLED = set()


def replace_from_household_response(response):
    if (not isinstance(response, dict) or set(response) != {"player_id", "sims"}
            or not isinstance(response["player_id"], str)
            or not _player_id(response["player_id"])
            or not isinstance(response["sims"], list)):
        raise ValueError("invalid household response")
    enabled = set()
    seen = set()
    for row in response["sims"]:
        if (not isinstance(row, dict) or set(row) != {"sim_id", "status"}
                or not _sim_id(row["sim_id"])
                or row["status"] not in ("unconfigured", "paused", "enabled")
                or row["sim_id"] in seen):
            raise ValueError("invalid household Sim status")
        seen.add(row["sim_id"])
        if row["status"] == "enabled":
            enabled.add(row["sim_id"])
    with _LOCK:
        _ENABLED.clear()
        _ENABLED.update(enabled)


def infos(roster):
    with _LOCK:
        enabled = set(_ENABLED)
    return [sim_info for sim_info in roster if sim_context.wire_sim_id(sim_info) in enabled]


def _player_id(value):
    return isinstance(value, str) and re.match(r"^player-[0-9a-f]{32}$", value) is not None


def _sim_id(value):
    return isinstance(value, str) and re.match(r"^[1-9][0-9]*$", value) is not None


def clear():
    with _LOCK:
        _ENABLED.clear()
