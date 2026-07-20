# Python 3.7. Executes the AI's tool calls against the live game.
#
# Two tools:
#   act             — run one action from the live affordance menu (available_actions).
#   set_aspiration  — make an aspiration track the Sim's ACTIVE life goal.
#
# `set_aspiration` is the ONE deliberate game write the AI can make outside the affordance system.
# It exists because progress and completion only accrue for the ACTIVE aspiration, so "the Sim
# decides to pursue X" has to mean "X becomes active" — there is no read-only way to express it.
# The write is exactly what EA's own `ui.aspirations.set_primary` command does:
# `sim_info.primary_aspiration = track`. The Sim then tracks it natively and we only READ progress.

from . import available_actions


def _act(sim_info, args):
    action_id = args.get("action_id")
    if not action_id:
        return {"status": "failed", "error": "no action_id"}
    return available_actions.execute(sim_info, action_id)


def _resolve_aspiration_track(aspiration_id):
    """The AspirationTrack CLASS for a stable id (its `__name__`), from the instance manager the
    options list was enumerated from. Returns None if it cannot be found — never guesses."""
    import services
    import sims4.resources
    mgr = services.get_instance_manager(sims4.resources.Types.ASPIRATION_TRACK)
    if mgr is None:
        return None
    for track in mgr.types.values():
        if getattr(track, "__name__", None) == aspiration_id:
            return track
    return None


def _set_aspiration(sim_info, args):
    """Make an aspiration the Sim's active life goal. The single sanctioned game write.

    Only accepts an id that is CURRENTLY a valid, available option for this Sim — the same gate the
    options list applied — so the AI cannot set a track the game would refuse.
    """
    if sim_info is None:
        return {"status": "failed", "error": "no sim"}
    aspiration_id = args.get("aspiration")
    if not aspiration_id:
        return {"status": "failed", "error": "no aspiration"}
    try:
        track = _resolve_aspiration_track(aspiration_id)
        if track is None:
            return {"status": "failed", "error": "unknown aspiration: %s" % aspiration_id}
        valid = getattr(track, "is_valid_for_sim", None)
        if valid is not None and not valid(sim_info):
            return {"status": "failed", "error": "not valid for this sim"}
        # THE WRITE. The property setter initialises the tracker, fires AspirationChanged and
        # applies the track's provided traits — exactly EA's own aspiration-panel path.
        sim_info.primary_aspiration = track
        return {"status": "acted", "aspiration": aspiration_id}
    except Exception as e:
        return {"status": "failed", "error": str(e)[:200]}


_DISPATCH = {"act": _act, "set_aspiration": _set_aspiration}


def execute(name, args, sim_info=None):
    fn = _DISPATCH.get(name)
    if fn is None:
        return {"error": "unknown tool: %s" % name}
    try:
        return fn(sim_info, args or {})
    except Exception as e:
        return {"error": str(e)[:200]}
