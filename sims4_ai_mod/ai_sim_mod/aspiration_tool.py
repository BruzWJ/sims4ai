# Python 3.7. Reflection aspiration owner with a queued user-intent mutation boundary.

from . import queued_actions, sim_context

TOOL_NAME = "set_aspiration"
IS_BODY = False
MAX_CALLS = 1


def valid_args(args):
    return (
        isinstance(args, dict)
        and set(args) == {"aspiration"}
        and isinstance(args["aspiration"], str)
        and args["aspiration"] != ""
        and args["aspiration"] == args["aspiration"].strip()
    )


def prepare(sim_info, args):
    if sim_info is None:
        raise ValueError("no sim")
    aspiration_id = args["aspiration"]
    track = sim_context.resolve_aspiration_track(sim_info, aspiration_id)
    if track is None:
        raise ValueError("aspiration unavailable: %s" % aspiration_id)
    return track


def execute(
        sim_info, track, _dispatch_id, _args, _generation, _control_epoch,
        execute_current):
    """Queue the setter at the same user-intent boundary as every synthetic write."""
    sim = sim_info.get_sim_instance()
    if sim is None:
        return queued_actions.result("unavailable")

    def _set():
        # This setter initialises the tracker, fires AspirationChanged and applies provided traits.
        sim_info.primary_aspiration = track
        return queued_actions.result("acted")

    return queued_actions.push_capability(
        sim,
        _set,
        False,
        execute_current,
    )


def after_receipt(_dispatch_id, _has_idle_state):
    pass


def abandon_receipt(_dispatch_id):
    pass
