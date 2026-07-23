# Python 3.7. Cheat-console commands for Sims4AI.
# All LLM logic lives in the host-side control plane; this module only:
#   - reads live Sim context
#   - POSTs to the control plane
#   - renders replies in-game

import logging
import queue
import threading
import time
import uuid

import sims4.commands

from . import (
    capture,
    config,
    decision_snapshot,
    driven,
    event_hooks,
    game_thread,
    http_client,
    lifecycle,
    player_id,
    tool_executor,
)
from . import sim_context as _sim_context
from .chat_ui import show_cheat_output, show_sim_message

_log = logging.getLogger("sims4ai.main")


def get_active_sim_info():
    """The Sim the player has SELECTED. Observation only.

    Selection decides which Sim the researcher is currently watching and nothing else. It must not
    decide which Sims are alive: a Sim the server has started lives at the same rate whether or not
    the camera is on it, or "did this model live well" silently becomes "was the human looking".
    """
    return _sim_context.get_active_sim_info()


def get_driven_sims():
    """Every enabled household Sim, never the selected-Sim global."""
    roster = _sim_context.household_sim_infos()
    if roster is None:
        driven.clear()
        return []
    return driven.infos(roster)


def _scope(sim_info):
    # Identity = (player_id, sim_id). NO lot/save component: sim_id is the stable engine id,
    # so a Sim keeps ONE continuous life no matter which lot/save it is on.
    return {
        "player_id": player_id.get_player_id(),
        "sim_id": _sim_context.wire_sim_id(sim_info),
    }


class _AsyncScheduler:
    """Small bounded owner for command HTTP delivery."""

    def __init__(self, workers=2, capacity=16):
        self._queue = queue.Queue(maxsize=capacity)
        self._lock = threading.Lock()
        self._threads = []
        self._workers = workers

    def submit(self, fn):
        with self._lock:
            if not self._threads:
                for index in range(self._workers):
                    thread = threading.Thread(
                        target=self._work,
                        name="Sims4AI-command-%s" % index,
                    )
                    thread.daemon = True
                    thread.start()
                    self._threads.append(thread)
            try:
                self._queue.put_nowait(fn)
                return True
            except queue.Full:
                return False

    def _work(self):
        while True:
            fn = self._queue.get()
            try:
                fn()
            except Exception as exc:
                _log.warning("[Sims4AI] command worker failed: %s", exc)
            finally:
                self._queue.task_done()


_ASYNC_SCHEDULER = _AsyncScheduler()


def _async(fn):
    return _ASYNC_SCHEDULER.submit(fn)



_FRIENDLY_ERRORS = {
    "CONTROL_PLANE_UNREACHABLE": "[plug] Sims4AI server isn't reachable. Check it's running and that your URL/key are set.",
    "AUTH_KEY_MISMATCH": "[key] Sims4AI key rejected. Check the API key in your Sims4AI config.",
    "NOT_YOUR_SIM": "[key] This Sim belongs to another account.",
}


def _handle_client_error(err, _connection):
    text = _FRIENDLY_ERRORS.get(getattr(err, "code", ""), str(err))
    show_cheat_output("[Sims4AI] %s" % text, _connection)
    if getattr(err, "hint", None):
        show_cheat_output("[Sims4AI] hint: %s" % err.hint, _connection)


def _queue_client_error(err, connection, zone_generation):
    game_thread.submit(
        lambda: _handle_client_error(err, connection), generation=zone_generation
    )


def _invalid_server_response(message):
    raise http_client.ControlPlaneError(message, code="INVALID_RESPONSE")


def _validate_status_response(response):
    """Validate the sole registered-Sim status success shape before rendering any member."""
    if not isinstance(response, dict) or set(response) != {"chain", "live", "recording"}:
        _invalid_server_response("server returned an invalid status envelope")
    chain = response["chain"]
    if not isinstance(chain, list):
        _invalid_server_response("server returned an invalid provider status chain")
    for entry in chain:
        if (not isinstance(entry, dict)
                or set(entry) != {"name", "healthy", "last_error", "observed_at"}
                or not isinstance(entry["name"], str)
                or entry["name"] == ""
                or entry["name"] != entry["name"].strip()
                or type(entry["healthy"]) is not bool
                or not (entry["last_error"] is None
                        or _is_exact_text(entry["last_error"]))
                or not (entry["observed_at"] is None
                        or _is_exact_text(entry["observed_at"]))
                or (entry["healthy"] and entry["last_error"] is not None)
                or (not entry["healthy"] and not entry["last_error"])):
            _invalid_server_response("server returned an invalid provider status observation")

    live = response["live"]
    if (not isinstance(live, dict)
            or set(live) != {
                "status", "control_epoch", "model", "max_llm_calls_per_hour", "scope",
            }
            or live["status"] not in ("unconfigured", "paused", "enabled")
            or type(live["control_epoch"]) is not int
            or live["control_epoch"] < 0
            or not (live["model"] is None or _is_exact_text(live["model"]))
            or not (live["max_llm_calls_per_hour"] is None
                    or _is_nonnegative_int(live["max_llm_calls_per_hour"]))):
        _invalid_server_response("server returned invalid live Sim status")
    counters = live["scope"]
    if (not isinstance(counters, dict)
            or set(counters) != {"decisions_this_session", "llm_calls_last_hour"}
            or not _is_nonnegative_int(counters["decisions_this_session"])
            or not _is_nonnegative_int(counters["llm_calls_last_hour"])):
        _invalid_server_response("server returned invalid scoped status counters")

    recording = response["recording"]
    if (not isinstance(recording, dict)
            or set(recording) != {
                "queued", "written", "dropped", "failed", "pending", "running", "startError",
            }
            or any(not _is_nonnegative_int(recording[key]) for key in (
                "queued", "written", "dropped", "failed", "pending",
            ))
            or type(recording["running"]) is not bool
            or not (recording["startError"] is None
                    or _is_exact_text(recording["startError"]))):
        _invalid_server_response("server returned invalid recording status")
    return response


def _is_nonnegative_int(value):
    return type(value) is int and value >= 0


def _is_exact_text(value):
    return isinstance(value, str) and value != "" and value == value.strip()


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
    # Always an intrusive thought, never a command. There is no second mode to branch on: the Sim
    # may act on this or dismiss it, and that is the whole point of the surface.
    show_cheat_output("[Sims4AI] intrusive thought -> %s: %s" % (sim_name, message), _connection)
    show_cheat_output("[Sims4AI] %s is thinking..." % sim_name, _connection)

    zone_generation = game_thread.generation()
    if zone_generation is None:
        show_cheat_output("[Sims4AI] This zone is still loading; try again in a moment.", _connection)
        return
    try:
        scope = _scope(sim_info)
    except (player_id.PlayerIdentityError, ValueError) as e:
        show_cheat_output("[Sims4AI] player identity unhealthy: %s" % e, _connection)
        return
    captured_at = time.time()
    request_id = str(uuid.uuid4())
    sim_id = _sim_context.wire_sim_id(sim_info)

    def _admit(capture_identity, committed):
        state = decision_snapshot.capture(sim_info)
        body = {
            "request_id": request_id,
            **capture_identity,
            "ts": captured_at,
            "scope": scope,
            "control_epoch": driven.control_epoch(sim_info),
            "player_message": message,
            **state,
            "mod_health": lifecycle.health(zone_generation),
        }

        def _worker():
            committed.wait()
            if not capture.is_current_request(
                    sim_id,
                    zone_generation,
                    body["capture_session_id"],
                    body["capture_sequence"],
                    body["request_id"]):
                return
            try:
                resp = http_client.post_chat(body)
                resp = tool_executor.run_response_loop(
                    resp,
                    body["request_id"],
                    sim_info=sim_info,
                    generation=zone_generation,
                    control_epoch=body["control_epoch"],
                    capture_session_id=body["capture_session_id"],
                    capture_sequence=body["capture_sequence"],
                )
            except http_client.ControlPlaneClientError as e:
                _queue_client_error(e, _connection, zone_generation)
                return
            except Exception as e:
                _queue_client_error(
                    http_client.ControlPlaneClientError(str(e)),
                    _connection,
                    zone_generation,
                )
                return
            reply = resp["reply"]

            def _show():
                show_cheat_output("[Sims4AI] %s: %s" % (sim_name, reply), _connection)
                show_sim_message(sim_info, reply)

            game_thread.submit(_show, generation=zone_generation)

        return _async(_worker)

    def _rejected():
        game_thread.submit(
            lambda: show_cheat_output(
                "[Sims4AI] Request queue is full; try again in a moment.",
                _connection,
            ),
            generation=zone_generation,
        )

    try:
        published = capture.publish(
            sim_id,
            zone_generation,
            request_id,
            _admit,
            rejected=_rejected,
        )
    except (capture.CaptureUnavailableError, KeyError, TypeError, ValueError) as e:
        _log.warning("[Sims4AI] exact chat snapshot unavailable: %s", e)
        show_cheat_output("[Sims4AI] Live Sim state is unavailable; try again.", _connection)
        return
    if published is None:
        show_cheat_output(
            "[Sims4AI] Request queue is full; try again in a moment.",
            _connection,
        )


@sims4.commands.Command("ai.status", command_type=sims4.commands.CommandType.Live)
def cmd_status(_connection=None):
    """Read-only instrument: server health + this Sim's live state + budget."""
    sim_info = get_active_sim_info()
    show_cheat_output("=" * 50, _connection)
    show_cheat_output("[Sims4AI] status", _connection)
    show_cheat_output("=" * 50, _connection)
    # Capture game state now, on the command's simulation thread. Only the HTTP request runs in
    # the worker; both success and error output return through this zone's pump generation.
    try:
        scope = _scope(sim_info) if sim_info else None
    except (player_id.PlayerIdentityError, ValueError) as e:
        identity_health = player_id.health()
        show_cheat_output("  player identity: FAIL", _connection)
        show_cheat_output("  %s" % e, _connection)
        show_cheat_output("  path: %s" % identity_health.get("path"), _connection)
        show_cheat_output("=" * 50, _connection)
        return
    identity_health = player_id.health()
    if sim_info is None:
        ctx = None
    else:
        sources = _sim_context.capture_decision_sources(sim_info)
        ctx = _sim_context.build_context_dict(sim_info, sources)
    zone_generation = game_thread.generation()
    if zone_generation is None:
        show_cheat_output("[Sims4AI] This zone is still loading; try again in a moment.", _connection)
        return
    local_health = lifecycle.health(zone_generation)
    show_cheat_output("  checking server...", _connection)

    def _worker():
        try:
            st = _validate_status_response(http_client.get_status_scoped(scope))
        except http_client.ControlPlaneClientError as e:
            _queue_client_error(e, _connection, zone_generation)
            return
        except Exception as e:
            _queue_client_error(
                http_client.ControlPlaneClientError(str(e)), _connection, zone_generation
            )
            return
        lines = []
        lines.append("  player identity: %s (%s)" % (
            "ok" if identity_health.get("healthy") else "FAIL",
            identity_health.get("source") or identity_health.get("error") or "unknown",
        ))
        lines.append("  mod hooks: %s" % (
            "healthy" if local_health.get("healthy") else "UNHEALTHY"
        ))
        state_bus = (local_health.get("components") or {}).get("state_bus") or {}
        lines.append("  state bus: %s (%s/%s events)" % (
            "ok" if state_bus.get("healthy") else "FAIL",
            len(state_bus.get("registered_members") or ()),
            len(state_bus.get("required_members") or ()),
        ))
        for entry in st["chain"]:
            if entry["healthy"]:
                flag = "ok"
            else:
                flag = "FAIL: %s" % entry["last_error"]
            lines.append("  %s: %s" % (entry["name"], flag))
        live = st["live"]
        status = live["status"]
        lines.append("  state:    %s" % status)
        lines.append("  living:   %s" % ("YES" if status == "enabled" else "no"))
        live_scope = live["scope"]
        lines.append("  decisions this session: %s" % live_scope["decisions_this_session"])
        lines.append("  LLM calls last hour:    %s / %s" % (
            live_scope["llm_calls_last_hour"], live["max_llm_calls_per_hour"]
        ))
        if ctx is not None:
            lines.extend((
                "-" * 50,
                "[Sims4AI] Sim: %s" % ctx.get("sim_name"),
                "        mood: %s" % ctx.get("mood", {}).get("name"),
                "        needs: %s" % ctx.get("needs"),
            ))
        lines.append("=" * 50)

        def _show():
            for line in lines:
                show_cheat_output(line, _connection)

        game_thread.submit(_show, generation=zone_generation)

    _async(_worker)



@sims4.commands.Command("ai.help", command_type=sims4.commands.CommandType.Live)
def cmd_help(_connection=None):
    lines = [
        "=" * 40,
        "  Sims4AI - autonomous-life research mod",
        "=" * 40,        "  ai.chat <msg>          - Plant an intrusive thought (the AI may act or ignore)",
        "  ai.status              - Control-plane/provider health + Sim state (read-only)",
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
    # Create <SIMS4AI_HOME>/api_key before anything else, so the very first thing a new install
    # does is put the file where the player has to paste their key — resolved by this process, on
    # the OS the game is running on. They no longer have to work out whether that means Windows or
    # WSL; they open the file that appeared and paste into it.
    _key_path = config.ensure_home()
    _log.warning("[Sims4AI] API key file: %s", _key_path)

    event_hooks.configure(
        driven_sims=get_driven_sims,
        scope_of=_scope,
        health_of=lifecycle.health,
    )
    if not lifecycle.install():
        _log.warning("[Sims4AI] lifecycle hook did not install; autonomy health is unavailable")
except Exception as e:
    _log.warning("[Sims4AI] autonomy wiring failed during mod import: %s", e)
