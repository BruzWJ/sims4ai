# Python 3.7 stdlib only.
"""Neutral facade for the one public ``act`` menu and its independent owners."""

import re
import time

from . import dialog_events, dynamic_actions, queued_actions
from . import sim_context as _sc

TOOL_NAME = "act"
IS_BODY = True
MAX_CALLS = 1

_SNAPSHOT_TTL_S = 2.0
_PREPARED_CAP = 512
# Order matters only for rendering. A standing window makes its owner exclusive anyway — see the
# modal rule in snapshot() — so the dialog owner is listed first to read first when it has one.
#
# There is no "always available" owner. There was: it hand-built descriptors for rewards, clubs,
# a calendar and inventory sales, and NONE of them ever ran `aop.test(context)` — so an infant was
# offered five "Schedule a Party" actions it could not possibly take, and an inventory sale whose
# label was a raw definition id. Everything real those surfaces claimed to reach is already
# enumerated and TESTED here: clubs ride the phone (the engine's own
# `provided_clubs_and_interactions_for_phone_gen`), inventory affordances ride `carrying`.
_OWNERS = (dialog_events, dynamic_actions)
_ACTION_ID_RE = re.compile(r"[0-9a-f]{64}")

# What an owner offers while a DIFFERENT owner holds the Sim in an open choice. Not a degraded
# scan — there is genuinely nothing to reach for until the standing choice is answered — so the
# status stays `ready` and the reason exists for the researcher reading the timeline, never for
# the model, which only ever sees the menu itself.
_HELD_ASIDE = {
    "entries": (),
    "health": {"status": "ready", "reasons": ("held_by_open_choice",)},
}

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
    """Merge owner snapshots without allowing one owner to gate the other.

    ONE EXCEPTION, and it is the game's own rule: an open choice is MODAL. While a window or a
    sub-menu is standing, the phone, the inventory and the fridge across the room are all
    unreachable until it is answered, so the owner holding it owns the WHOLE menu and every other
    owner offers nothing. Merging them would be a menu no player could ever see, and it invites
    the agent to wander off mid-choice and strand the window it just opened.

    The rule is per-continuation and owner-agnostic — whoever answers for this dispatch is
    exclusive. Nothing here knows what a picker, a recipe or a sub-menu is.
    """
    now = time.time()
    key = _sim_key(sim_info)
    cached = _last_snapshot.get(key)
    if (continuation_id is None and not fresh and cached is not None
            and now - cached["ts"] < _SNAPSHOT_TTL_S):
        return _payload(cached["states"])

    held = None
    if continuation_id is not None:
        for owner in _OWNERS:
            # consume_continuation POPS, so it is asked exactly once per owner.
            opened = owner.consume_continuation(sim_info, continuation_id)
            if opened is not None:
                held = (owner, opened)
                break
    if held is None:
        # A window the GAME opened holds the Sim just as firmly, and arrives with no dispatch of
        # ours to carry a continuation. So the question is not "did we open something" but "is
        # anything holding this Sim" — asked of every owner, answered by whichever one is.
        for owner in _OWNERS:
            if owner.holds(sim_info):
                held = (owner, owner.snapshot(sim_info, sources))
                break

    states = {}
    prepared = {}
    for owner in _OWNERS:
        if held is None:
            result = owner.snapshot(sim_info, sources)
        elif owner is held[0]:
            result = held[1]
        else:
            result = _HELD_ASIDE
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
        return queued_actions.result("unavailable")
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
