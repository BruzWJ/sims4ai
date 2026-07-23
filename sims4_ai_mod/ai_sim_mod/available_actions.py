# Python 3.7 stdlib only.
"""Neutral facade for the one public ``act`` menu and its independent owners."""

import re
import time

from . import dynamic_actions, life_actions
from . import sim_context as _sc

TOOL_NAME = "act"
IS_BODY = True
MAX_CALLS = 1

_SNAPSHOT_TTL_S = 2.0
_PREPARED_CAP = 512
_OWNERS = (dynamic_actions, life_actions)
_ACTION_ID_RE = re.compile(r"[0-9a-f]{64}")

# Combined snapshots are short-lived; prepared owner resolvers survive newer snapshots.
_last_snapshot = {}
_prepared = {}
_receipt_callbacks = {}


def valid_args(args):
    return (
        isinstance(args, dict)
        and set(args) == {"action_id", "reason", "preempt"}
        and isinstance(args["action_id"], str)
        and _ACTION_ID_RE.fullmatch(args["action_id"]) is not None
        and isinstance(args["reason"], str)
        and type(args["preempt"]) is bool
    )


def _sim_key(sim_info):
    return _sc.wire_sim_id(sim_info)


def _payload(states):
    return {
        "available_actions": {
            name: {
                "entries": list(state["entries"]),
                "health": {
                    "status": state["health"]["status"],
                    "reasons": list(state["health"]["reasons"]),
                },
            }
            for name, state in states.items()
        },
    }


def _store_prepared(key, prepared):
    existing = _prepared.setdefault(key, {})
    if len(existing) + len(prepared) > _PREPARED_CAP:
        _prepared[key] = prepared
    else:
        existing.update(prepared)


def snapshot(sim_info, sources, fresh=False, continuation_id=None):
    """Merge owner snapshots without allowing one owner to gate the other."""
    now = time.time()
    key = _sim_key(sim_info)
    cached = _last_snapshot.get(key)
    if (continuation_id is None and not fresh and cached is not None
            and now - cached["ts"] < _SNAPSHOT_TTL_S):
        return _payload(cached["states"])

    states = {}
    prepared = {}
    for owner in _OWNERS:
        result = (
            owner.consume_continuation(sim_info, continuation_id)
            if continuation_id is not None
            else None
        )
        if result is None:
            result = owner.snapshot(sim_info, sources)
        entries = []
        for entry, resolver in result["entries"]:
            entries.append(entry)
            prepared[entry["id"]] = (owner, resolver)
        states[owner.OWNER] = {
            "entries": entries,
            "health": result["health"],
        }
    _store_prepared(key, prepared)
    if continuation_id is None:
        _last_snapshot[key] = {"ts": now, "states": states}
    return _payload(states)


def prepare(sim_info, args):
    return _prepared.get(_sim_key(sim_info), {}).get(args["action_id"])


def execute(
        sim_info, prepared, dispatch_id, args, generation, control_epoch,
        execute_current):
    """Route an offered id back to the owner that produced it."""
    if prepared is None:
        return {"status": "unavailable"}
    owner, resolver = prepared
    try:
        result = owner.execute(
            sim_info, resolver, dispatch_id, args, generation, control_epoch,
            execute_current,
        )
        if owner.tracks_receipt(result):
            _receipt_callbacks[dispatch_id] = owner
        return result
    finally:
        _last_snapshot.pop(_sim_key(sim_info), None)


def after_receipt(dispatch_id, has_idle_state):
    owner = _receipt_callbacks.pop(dispatch_id, None)
    if owner is not None:
        owner.after_receipt(dispatch_id, has_idle_state)


def abandon_receipt(dispatch_id):
    owner = _receipt_callbacks.pop(dispatch_id, None)
    if owner is not None:
        owner.abandon_receipt(dispatch_id)


def discard_continuation(sim_info, dispatch_id):
    for owner in _OWNERS:
        owner.discard_continuation(sim_info, dispatch_id)


def clear():
    _last_snapshot.clear()
    _prepared.clear()
    _receipt_callbacks.clear()
    for owner in _OWNERS:
        owner.clear()
