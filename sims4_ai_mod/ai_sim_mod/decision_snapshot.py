# Python 3.7. Capture the current context and canonical action surface.

from . import available_actions, sim_context


def capture(sim_info, fresh=False, continuation_id=None):
    """Capture live perception and the complete action surface."""
    sources = sim_context.capture_decision_sources(sim_info)
    context = sim_context.build_decision_context(sim_info, sources)
    action_state = available_actions.snapshot(
        sim_info,
        sources,
        fresh=fresh,
        continuation_id=continuation_id,
    )
    return {
        "sim_context": context,
        "available_actions": action_state["available_actions"],
    }
