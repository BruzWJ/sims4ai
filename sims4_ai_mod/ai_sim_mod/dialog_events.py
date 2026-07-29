# Python 3.7, stdlib only.
"""Choice windows the GAME opens, made into something the Sim can answer.

Some of a life's turning points are not interactions. The game decides on its own that you found
some cash in the bathroom, or that a friend wants something, and it puts a window on screen with
two or three ways it could go. Nothing about that crosses the mod's other hooks: no affordance
executes, and the state-event bus has no member for it. So the agent was never told, the window
sat there, and — because `UiDialogService.dialog_show` PAUSES THE GAME CLOCK for a modal — the Sim
stopped living until a human clicked something.

There is exactly ONE capture point and it is not a family: `UiDialogService.dialog_show` is the
single funnel every dialog in the game passes through. Nothing here knows what a drama node is, or
cash, or a bathroom; it reads whatever responses the instance exposes and offers them. A window it
cannot read is LEFT ALONE for the human rather than guessed at.
"""

import hashlib
import json
import logging

# NOT event_hooks at import time: this module is one of available_actions' owners, and
# event_hooks reaches available_actions through decision_snapshot. Waking a Sim is a runtime
# concern, so the import is taken where it is used.
from . import driven, game_thread, queued_actions
from . import injector as _injector
from . import sim_context as _sc

_log = logging.getLogger("sims4ai.dialog_events")

# This module is one of the `act` menu's owners (available_actions._OWNERS). While a window is
# standing it is the ONLY owner that offers anything, because a modal is modal — see
# available_actions.snapshot.
OWNER = "dialog"

# ui.ui_dialog.ButtonType, read off the shipped enum (`10000..10006`, plus `CLOSED = -1`). Named
# constants rather than a probe because these are stable protocol values the client also speaks,
# and the mod already answers pickers with OK/CANCEL by the same numbers.
_NO_RESPONSE = 10000
_CANCEL = 10002

_INSTALLED = False

# One standing window per Sim. A modal is modal: there is never a second.
_standing = {}


def _dialog_responses(dialog):
    """Every way this window can be answered, as (response_id, words).

    Probed, never named: `responses` is the base-class property every dialog kind exposes, and a
    kind that answers some other way simply yields nothing and is left for the human.
    """
    rows = []
    try:
        # `UiDialogBase.responses` is `tuple(self._get_responses_gen())`, and UiDialog's generator
        # yields its tuned responses, whatever `set_responses()` wrote (`_additional_responses`)
        # and the ok/cancel buttons (`ui_responses`) — so this one read covers every way a window
        # can offer a choice, including the drama-node path that only ever calls set_responses.
        responses = getattr(dialog, "responses", None) or ()
    except Exception:
        return rows
    seen = set()
    for response in responses:
        try:
            response_id = getattr(response, "dialog_response_id", None)
            # NO_RESPONSE is not a choice — it is the engine's marker for "this button answers
            # nothing", and `has_responses` excludes it for exactly that reason. Offering it would
            # put a do-nothing option on the menu that reads like a decision.
            if response_id is None or response_id == _NO_RESPONSE or response_id in seen:
                continue
            seen.add(response_id)
            rows.append((response_id, _sc.humanize_tuning_name(_response_words(response))))
        except Exception:
            continue
    return rows


def _response_words(response):
    """Readable words for one response. Its text is a localized hash, so the tuning name carries."""
    for attribute in ("text", "ui_request", "response_id"):
        try:
            value = getattr(response, attribute, None)
        except Exception:
            continue
        if value is None:
            continue
        rendered = str(value)
        if rendered and "0x" not in rendered and len(rendered) < 60:
            return rendered
    return str(getattr(response, "dialog_response_id", "choice"))


def _escapable(dialog):
    """Whether walking away is a thing this window permits.

    The engine answers this itself: `UiDialogOption.DISABLE_CLOSE_BUTTON` is the flag that makes a
    window one you must answer. A cooking or shopping picker leaves it clear; a story beat that
    demands a decision sets it. Nothing here decides per family — a window that cannot say is
    treated as escapable, because the alternative is stranding the Sim in front of it.
    """
    try:
        from ui.ui_dialog import UiDialogOption
        options = getattr(dialog, "dialog_options", 0) or 0
        return not bool(options & UiDialogOption.DISABLE_CLOSE_BUTTON)
    except Exception:
        return True


def _owner_sim_info(dialog):
    """The Sim this window is about, if it names one we drive."""
    for attribute in ("_owner", "owner", "sim_info", "_target_sim_id"):
        try:
            value = getattr(dialog, attribute, None)
        except Exception:
            continue
        if value is None:
            continue
        info = getattr(value, "sim_info", value)
        try:
            if driven.contains(info):
                return info
        except Exception:
            continue
    return None


def standing(sim_info):
    """The window this Sim is being held by, or None."""
    try:
        return _standing.get(_sc.wire_sim_id(sim_info))
    except Exception:
        return None


def clear(sim_key=None):
    if sim_key is None:
        _standing.clear()
    else:
        _standing.pop(sim_key, None)


def answer(sim_info, response_id):
    """Answer the standing window the way a click does. True when the engine took it."""
    held = standing(sim_info)
    if held is None:
        return False
    try:
        import services
        service = services.ui_dialog_service()
        service.dialog_respond(held["dialog_id"], response_id)
    except Exception as e:
        _log.warning("[Sims4AI] dialog_events: answering failed: %s", e)
        return False
    finally:
        clear(held["sim_key"])
    return True


def _stable_id(dialog_id, response_id):
    encoded = json.dumps([dialog_id, response_id], ensure_ascii=True, sort_keys=True,
                         separators=(",", ":"))
    return hashlib.sha256(("dialog|%s" % encoded).encode("utf-8")).hexdigest()


def snapshot(sim_info, _sources):
    """What this Sim can answer with — nothing at all unless a window is standing."""
    held = standing(sim_info)
    if held is None:
        return {"entries": [], "health": {"status": "ready", "reasons": []}}
    entries = []
    for response_id, words in held["responses"]:
        entries.append(({
            "id": _stable_id(held["dialog_id"], response_id),
            "label": words,
            "target": "",
            "source": "dialog",
            "category": "choice",
        }, {"dialog_id": held["dialog_id"], "response_id": response_id, "label": words}))
    # Walking away is NOT on this list. Doing nothing is already how a Sim declines anything, and
    # a "Leave it" entry would be a second way to say the one thing the turn can already say —
    # while also reading like a decision the Sim made rather than one it didn't. A turn that ends
    # with no act releases the window instead: see `release_unanswered`.
    return {"entries": entries, "health": {"status": "ready", "reasons": []}}


def execute(sim_info, resolver, _dispatch_id, _args, _generation, _control_epoch,
            execute_current):
    """Answer the standing window with the chosen response."""
    execute_current()
    held = standing(sim_info)
    if held is None or held["dialog_id"] != resolver["dialog_id"]:
        # It closed underneath us — a human clicked it, or the zone turned over.
        return queued_actions.result("gone")
    response_id = resolver["response_id"]
    try:
        import services
        service = services.ui_dialog_service()
        # `dialog_respond` runs whichever handler the family registered, exactly as a click would.
        service.dialog_respond(held["dialog_id"], response_id)
    except Exception as error:
        return queued_actions.result("failed", error)
    finally:
        clear(held["sim_key"])
    return queued_actions.result("acted")


def holds(sim_info):
    """A standing window is modal: nothing else is reachable until it is answered."""
    return standing(sim_info) is not None


def consume_continuation(_sim_info, _dispatch_id):
    return None


def discard_continuation(_sim_info, _dispatch_id):
    return None


def tracks_receipt(_result):
    return False


def after_receipt(_dispatch_id, _has_idle_state):
    return None


def abandon_receipt(_dispatch_id):
    return None


def release_unanswered(sim_info):
    """The Sim was asked and chose not to answer. Let the window go, if it can be let go.

    Doing nothing is the whole exit mechanism — there is no menu entry for it — so this is where a
    declined window actually closes. `DIALOG_RESPONSE_CANCEL` is what the close button sends, so
    every family's own handler sees exactly what it would see from a person walking away.

    A window that disabled its close button is LEFT STANDING: the game means that one to be
    answered, and cancelling it anyway would decide something on the Sim's behalf. The Sim will be
    asked again — and until then the clock a modal paused stays paused, which is the game's own
    consequence for not answering, not ours to work around.
    """
    held = standing(sim_info)
    if held is None or not held["escapable"]:
        return False
    try:
        import services
        services.ui_dialog_service().dialog_respond(held["dialog_id"], _CANCEL)
    except Exception as e:
        _log.warning("[Sims4AI] dialog_events: releasing failed: %s", e)
        return False
    finally:
        clear(held["sim_key"])
    return True


def _capture(dialog):
    """Record one standing window and wake the Sim it belongs to."""
    responses = _dialog_responses(dialog)
    if not responses:
        # Not something we can answer — a notification, or a shape we do not understand. Left
        # exactly as it is, for whoever is at the keyboard.
        return
    sim_info = _owner_sim_info(dialog)
    if sim_info is None:
        return
    try:
        sim_key = _sc.wire_sim_id(sim_info)
    except Exception:
        return
    _standing[sim_key] = {
        "sim_key": sim_key,
        "dialog_id": getattr(dialog, "dialog_id", None),
        "responses": responses,
        "escapable": _escapable(dialog),
    }
    from . import event_hooks
    event_hooks.emit(
        "dialog_opened",
        payload={"choices": [words for _id, words in responses]},
        sim_info=sim_info,
        # A modal pauses the clock: nothing else will happen until this is answered, so it cannot
        # wait behind the routine-emission hold.
        urgent=True,
    )


def install():
    """Wrap the one funnel every dialog passes through."""
    global _INSTALLED
    if _INSTALLED:
        return True
    try:
        from ui.ui_dialog_service import UiDialogService
    except Exception as e:
        _log.warning("[Sims4AI] dialog_events: cannot import UiDialogService: %s", e)
        return False
    try:
        @_injector.inject_to(UiDialogService, "dialog_show")
        def _shown(original, self, dialog, *args, **kwargs):
            # The engine's own work happens first and unconditionally: whatever we do with this
            # window, showing it must never depend on us.
            result = original(self, dialog, *args, **kwargs)
            try:
                if game_thread.generation() is not None:
                    _capture(dialog)
            except Exception as e:
                _log.warning("[Sims4AI] dialog_events: capture failed: %s", e)
            return result

        _INSTALLED = True
        return True
    except Exception as e:
        _log.warning("[Sims4AI] dialog_events install failed: %s", e)
        return False
