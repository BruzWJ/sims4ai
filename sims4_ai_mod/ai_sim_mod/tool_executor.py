# Python 3.7. Executes the single dynamic `act` tool against the live game.
#
# There is no per-action code any more. The AI chooses an action id from the live menu the mod
# enumerated (available_actions), and `act` runs exactly that — resolving the cached affordance and
# pushing it on the sim thread. Perception (needs/mood/relationships) is pushed in sim_context, so
# there are no "read" tools either.

from . import available_actions


def _act(sim_info, args):
    action_id = args.get("action_id")
    if not action_id:
        return {"status": "failed", "error": "no action_id"}
    return available_actions.execute(sim_info, action_id)


_DISPATCH = {"act": _act}


def execute(name, args, sim_info=None):
    fn = _DISPATCH.get(name)
    if fn is None:
        return {"error": "unknown tool: %s" % name}
    try:
        return fn(sim_info, args or {})
    except Exception as e:
        return {"error": str(e)[:200]}
