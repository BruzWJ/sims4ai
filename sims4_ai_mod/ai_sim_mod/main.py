# Python 3.7. Cheat-console commands for Sims4AI.
# All LLM logic lives in the host-side sidecar; this module only:
#   - reads live Sim context
#   - POSTs to the sidecar
#   - renders replies in-game

import threading
import uuid

import sims4.commands

from . import (
    available_actions,
    event_hooks,
    http_client,
    lifecycle,
    player_id,
    tool_executor,
)
from . import sim_context as _sim_context
from .chat_ui import show_cheat_output, show_sim_message


def build_context_dict(sim_info):
    return _sim_context.build_context_dict(sim_info)


def get_active_sim_info():
    """The Sim the player has SELECTED. Observation only.

    Selection decides which Sim the researcher is currently watching and nothing else. It must not
    decide which Sims are alive: a Sim the server has started lives at the same rate whether or not
    the camera is on it, or "did this model live well" silently becomes "was the human looking".
    """
    return _sim_context.get_active_sim_info()


def get_driven_sims():
    """Every Sim this install may live — the whole household, selected or not.

    The mod does not know which Sims the operator has STARTED; that is database state and lives on
    the server. So it reports for all of them and the server decides, returning `disabled` for a
    Sim that is not running. Caching the enabled set here would be a second copy of the truth that
    goes stale the moment somebody presses Start in the control plane.

    Emitting for a stopped Sim costs one request that is refused early, before any model call. The
    per-Sim floor here and `min_response_interval_s` on the server both bound how often that can
    happen.
    """
    try:
        roster = _sim_context.household_sim_infos()
        if roster:
            return roster
    except Exception:
        pass
    one = get_active_sim_info()
    return [one] if one is not None else []


def _derive_player_id():
    return player_id.get_player_id()


def _scope(sim_info):
    # Identity = (player_id, sim_id). NO lot/save component: sim_id is the stable engine id,
    # so a Sim keeps ONE continuous life no matter which lot/save it is on. sim_id "0" is the
    # "no active Sim" fallback; the sidecar rejects it rather than merge id-less Sims.
    return {
        "player_id": _derive_player_id(),
        "sim_id": str(getattr(sim_info, "sim_id", "0")),
    }


def _async(fn, *args, **kwargs):
    t = threading.Thread(target=fn, args=args, kwargs=kwargs)
    t.daemon = True
    t.start()


# Sidecar mode, cached (refreshed from /v1/status). Default 'autonomous' — the research posture.
# Read on the sim thread from the interaction hook, so it must never trigger a blocking HTTP call.
_MODE_CACHE = {"mode": "autonomous"}


def _refresh_mode():
    try:
        m = http_client.get_status_scoped(None).get("mode")
        if m:
            _MODE_CACHE["mode"] = m
    except Exception:
        pass



_FRIENDLY_ERRORS = {
    "SIDECAR_UNREACHABLE": "[plug] Sims4AI server isn't reachable. Check it's running and that your URL/key are set.",
    "AUTH_TOKEN_MISMATCH": "[key] Sims4AI key rejected. Check the API key in your Sims4AI config.",
    "PROVIDER_CHAIN_EXHAUSTED": "*my brain feels foggy, Player - try in a second*",
    "RATE_LIMITED": "*Ugh, my brain is overloaded... try again in a sec.*",
    "TIMEOUT": "*...sorry, I spaced out. Ask again?*",
    "TOOL_BLOCKED": "*I'm not allowed to do that right now.*",
    "PLAYER_PRIORITY_LOCK": "*you just told me to do something - let me finish first.*",
    "NOT_YOUR_SIM": "[key] This Sim belongs to another account.",
    "UNCONFIGURED": "*I don't have a mind yet - pick a model for me in the control plane.*",
}


def render_friendly_error(code, message, hint):
    _ = hint
    if code in _FRIENDLY_ERRORS:
        return _FRIENDLY_ERRORS[code]
    return message


def _handle_client_error(err, _connection):
    text = render_friendly_error(getattr(err, "code", "SIMS4AI_CLIENT_ERROR"), str(err), getattr(err, "hint", None))
    show_cheat_output("[Sims4AI] %s" % text, _connection)
    if getattr(err, "hint", None):
        show_cheat_output("[Sims4AI] hint: %s" % err.hint, _connection)


@sims4.commands.Command("ai.chat", command_type=sims4.commands.CommandType.Live)
def cmd_chat(*args, _connection=None):
    message = " ".join(args).strip()
    if not message:
        show_cheat_output("[Sims4AI] Usage: ai.chat <your message>", _connection)
        return

    sim_info = get_active_sim_info()
    if sim_info is None:
        show_cheat_output("[Sims4AI] No active Sim found.", _connection)
        return

    sim_name = "%s %s" % (sim_info.first_name, sim_info.last_name)
    if _MODE_CACHE["mode"] == "autonomous":
        # Not a command — an intrusive thought the AI may act on or dismiss.
        show_cheat_output("[Sims4AI] intrusive thought -> %s: %s" % (sim_name, message), _connection)
    else:
        show_cheat_output("[Sims4AI] You -> %s: %s" % (sim_name, message), _connection)
    show_cheat_output("[Sims4AI] %s is thinking..." % sim_name, _connection)

    body = {
        "request_id": str(uuid.uuid4()),
        "scope": _scope(sim_info),
        "player_message": message,
        "sim_context": build_context_dict(sim_info),
    }

    def _worker():
        try:
            # Enumerate off the cheat-command thread (which IS the sim thread) so the snapshot's
            # sim-thread marshalling never blocks it.
            body["available_actions"] = available_actions.snapshot(sim_info)
            resp = http_client.post_chat(body)
            while resp.get("tool_calls"):
                results = {}
                for tc in resp["tool_calls"]:
                    results[tc["id"]] = tool_executor.execute(tc["name"], tc.get("args", {}), sim_info=sim_info)
                resp = http_client.post_tools_result({"request_id": body["request_id"], "results": results})
        except http_client.SimAIClientError as e:
            _handle_client_error(e, _connection)
            return
        reply = resp.get("reply", "*confused Simlish noises*")
        show_cheat_output("[Sims4AI] %s: %s" % (sim_name, reply), _connection)
        show_sim_message(sim_info, reply)

    _async(_worker)


@sims4.commands.Command("ai.status", command_type=sims4.commands.CommandType.Live)
def cmd_status(_connection=None):
    """Read-only research instrument: sidecar/provider health + this Sim's live state + budget."""
    sim_info = get_active_sim_info()
    show_cheat_output("=" * 50, _connection)
    show_cheat_output("[Sims4AI] Sidecar status", _connection)
    show_cheat_output("=" * 50, _connection)
    try:
        # `get_status_scoped(None)` for the no-Sim case, NOT `get_status()` — that function was
        # deleted and this branch kept calling it, so `ai.status` raised AttributeError precisely
        # when a player ran it to find out why nothing was happening.
        st = http_client.get_status_scoped(_scope(sim_info) if sim_info else None)
    except http_client.SimAIClientError as e:
        _handle_client_error(e, _connection)
        return
    if st.get("mode"):
        _MODE_CACHE["mode"] = st["mode"]
    for entry in st.get("chain", []):
        flag = "ok" if entry.get("healthy") else ("FAIL: %s" % entry.get("last_error"))
        show_cheat_output("  %s: %s" % (entry.get("name"), flag), _connection)
    show_cheat_output("  mode:     %s" % st.get("mode"), _connection)
    show_cheat_output("  autonomy: %s" % st.get("autonomy"), _connection)
    show_cheat_output("  memory:   %s" % st.get("memory_provider"), _connection)
    live = st.get("live", {}) or {}
    show_cheat_output("  living:   %s" % ("YES" if live.get("enabled") else "no"), _connection)
    sc = live.get("scope") or {}
    if sc:
        show_cheat_output("  decisions this session: %s" % sc.get("decisions_this_session"), _connection)
        show_cheat_output("  LLM calls last hour:    %s / %s"
                          % (sc.get("llm_calls_last_hour"), live.get("max_llm_calls_per_hour")), _connection)
    if sim_info is not None:
        ctx = build_context_dict(sim_info)
        show_cheat_output("-" * 50, _connection)
        show_cheat_output("[Sims4AI] Sim: %s" % ctx.get("sim_name"), _connection)
        show_cheat_output("        mood: %s" % ctx.get("mood", {}).get("name"), _connection)
        show_cheat_output("        needs: %s" % ctx.get("needs"), _connection)
    show_cheat_output("=" * 50, _connection)



@sims4.commands.Command("ai.help", command_type=sims4.commands.CommandType.Live)
def cmd_help(_connection=None):
    lines = [
        "=" * 40,
        "  Sims4AI - autonomous-life research mod",
        "=" * 40,        "  ai.chat <msg>          - Plant an intrusive thought (the AI may act or ignore)",
        "  ai.status              - Sidecar/provider health + Sim state (read-only)",
        "  ai.help                - Show this help",
        "=" * 40,
    ]
    for line in lines:
        show_cheat_output(line, _connection)


# ─── Autonomy wiring ─────────────────────────────────────────────────────────
# This is what turns the mod on. Without these two calls the module imports `event_hooks` and
# `lifecycle` and never uses them: no Zone injector is registered, so `_on_zone_ready` never
# fires, so the game-thread pump, the event hooks and the heartbeat never start — and even if
# they did, `emit()` bails immediately because it has no way to resolve the active Sim.
#
# The result is a mod that loads cleanly, registers its cheats, and never sends a single event.
# Autonomy looks "off" with nothing in the log to say why.
#
# Wrapped in try/except because this runs at import time inside the game's loader: an exception
# here would fail the whole mod rather than degrade one feature.
try:
    event_hooks.configure(
        active_sim=get_active_sim_info,
        driven_sims=get_driven_sims,
        scope_of=_scope,
        context_of=build_context_dict,
    )
    lifecycle.install()
except Exception:
    pass
