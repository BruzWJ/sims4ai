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

import re
import uuid

from . import available_actions, dispatch_coordinator, game_thread, http_client, sim_context


def _act(sim_info, args, dispatch_id):
    action_id = args["action_id"]
    return available_actions.execute_on_thread(
        sim_info, action_id, dispatch_id, args["preempt"]
    )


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


def _set_aspiration(sim_info, args, _dispatch_id):
    """Make an aspiration the Sim's active life goal. The single sanctioned game write.

    Only accepts an id that is CURRENTLY a valid, available option for this Sim — the same gate the
    options list applied — so the AI cannot set a track the game would refuse.
    """
    if sim_info is None:
        return {"status": "failed", "error": "no sim"}
    aspiration_id = args["aspiration"]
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

_RESPONSE_KEYS = {"request_id", "reply", "provider", "tool_calls", "decision"}
_RECEIPT_KEYS = {"receipt_id", "request_id", "result_fingerprint", "dispatch_ids"}


def _invalid_response(message):
    raise http_client.ControlPlaneError(message, code="INVALID_RESPONSE")


def _is_exact_text(value):
    return isinstance(value, str) and value != "" and value == value.strip()


def _is_canonical_uuid(value):
    if not _is_exact_text(value):
        return False
    try:
        return str(uuid.UUID(value)) == value
    except (ValueError, AttributeError, TypeError):
        return False


def _validate_tool_args(name, args):
    if name == "act":
        if (not isinstance(args, dict)
                or set(args) != {"action_id", "reason", "preempt"}
                or not _is_exact_text(args["action_id"])
                or not isinstance(args["reason"], str)
                or type(args["preempt"]) is not bool):
            _invalid_response("server returned invalid act arguments")
        return
    if name == "set_aspiration":
        if (not isinstance(args, dict)
                or set(args) != {"aspiration"}
                or not _is_exact_text(args["aspiration"])):
            _invalid_response("server returned invalid set_aspiration arguments")
        return
    _invalid_response("server returned an unknown tool name")


def _validate_tool_call(call):
    if not isinstance(call, dict) or set(call) != {"id", "name", "args"}:
        _invalid_response("server returned an invalid tool dispatch")
    if not _is_canonical_uuid(call["id"]):
        _invalid_response("server returned a non-UUID dispatch id")
    if not isinstance(call["name"], str):
        _invalid_response("server returned an invalid tool name")
    _validate_tool_args(call["name"], call["args"])
    return call


def _validate_response(response, request_id, require_receipt=False):
    expected = set(_RESPONSE_KEYS)
    if require_receipt:
        expected.add("settlement_receipt")
    if not isinstance(response, dict) or set(response) != expected:
        _invalid_response("server returned an invalid response envelope")
    if (response["request_id"] != request_id
            or not isinstance(response["reply"], str)
            or not _is_exact_text(response["provider"])
            or not _is_exact_text(response["decision"])
            or not isinstance(response["tool_calls"], list)):
        _invalid_response("server returned invalid response fields or request identity")
    dispatch_ids = []
    for raw_call in response["tool_calls"]:
        call = _validate_tool_call(raw_call)
        if call["id"] in dispatch_ids:
            _invalid_response("server returned a duplicate dispatch id")
        dispatch_ids.append(call["id"])
    if require_receipt:
        receipt = response["settlement_receipt"]
        if (not isinstance(receipt, dict) or set(receipt) != _RECEIPT_KEYS
                or not _is_canonical_uuid(receipt["receipt_id"])
                or receipt["request_id"] != request_id
                or not isinstance(receipt["result_fingerprint"], str)
                or re.fullmatch(r"[0-9a-f]{64}", receipt["result_fingerprint"]) is None
                or not isinstance(receipt["dispatch_ids"], list)
                or not receipt["dispatch_ids"]
                or not all(_is_canonical_uuid(value) for value in receipt["dispatch_ids"])
                or len(set(receipt["dispatch_ids"])) != len(receipt["dispatch_ids"])):
            _invalid_response("server returned an invalid settlement receipt")
    return response


def execute(name, args, sim_info=None, generation=None, dispatch_id=None):
    if not _is_canonical_uuid(dispatch_id):
        _invalid_response("server returned a non-UUID dispatch id")
    _validate_tool_args(name, args)

    def _run():
        try:
            result = _DISPATCH[name](sim_info, args, dispatch_id)
        except Exception as e:
            result = {"status": "failed", "error": str(e)[:200]}
        sim = sim_info.get_sim_instance() if sim_info is not None else None
        if sim is not None and available_actions._is_idle(sim):
            result.update(available_actions.fresh_state_on_thread(sim_info))
            result["sim_context"] = sim_context.build_context_dict(sim_info)
        return result

    ok, result = game_thread.run_on_sim_thread_sync(
        _run, timeout=8.0, generation=generation
    )
    return result if ok else {"status": "failed", "error": str(result)[:200]}


def run_response_loop(response, request_id, sim_info=None, generation=None):
    """Execute each dispatch once, then report the captured envelope until durably receipted."""
    if not _is_canonical_uuid(request_id):
        _invalid_response("active request id is invalid")
    current = _validate_response(response, request_id)
    while current["tool_calls"]:
        calls = current["tool_calls"]
        results = {}
        for call in calls:
            dispatch_id = call["id"]
            results[dispatch_id] = execute(
                call["name"], call["args"], sim_info=sim_info,
                generation=generation, dispatch_id=dispatch_id,
            )
        # post_tools_result serializes this dictionary once and retries those same bytes. Nothing
        # above this line is repeated, so transport ambiguity can never execute the tool twice.
        current = _validate_response(http_client.post_tools_result({
            "request_id": request_id,
            "results": results,
        }), request_id, require_receipt=True)
        if not dispatch_coordinator.acknowledge_receipt(
                request_id, current["settlement_receipt"], results):
            raise http_client.ControlPlaneError(
                "tool result response had no matching durable settlement receipt",
                code="RESULT_NOT_SETTLED",
            )
    return current
