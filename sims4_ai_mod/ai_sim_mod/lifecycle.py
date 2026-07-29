# Python 3.7 stdlib only.
# Wires the autonomous machinery to the zone lifecycle. On zone spin-up (which runs on
# the sim thread, after TimeService is up) we start the game-thread pump, install the
# event hooks + heartbeat, then send one canonical heartbeat to prime the loop. On teardown we
# stop the pump and heartbeat.
#
# Uses the target build's exact do_zone_spin_up / on_teardown method signatures.
# All best-effort: if the Sims 4 zone module isn't importable, we no-op and the manual
# cheats still work.

import logging
import queue
import threading

from . import (
    available_actions,
    capture,
    dialog_events,
    dispatch_coordinator,
    driven,
    event_hooks,
    game_events,
    game_thread,
    heartbeat,
    http_client,
    player_id,
    sim_context,
    tool_executor,
)
from . import injector as _injector

_log = logging.getLogger("sims4ai.lifecycle")

_INSTALLED = False
_HEALTH_LOCK = threading.Lock()
_ACTIVE_ZONE_GENERATION = None
_lifecycle_errors = []


class _HouseholdWorker:
    """One process-local FIFO for every household registration."""

    def __init__(self):
        self._queue = queue.Queue()
        self._lock = threading.Lock()
        self._thread = None
        self._closed = False

    def submit(self, job):
        with self._lock:
            if self._closed:
                return False
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._work,
                    name="Sims4AI-household",
                )
                self._thread.daemon = True
                self._thread.start()
            self._queue.put(job)
            return True

    def _work(self):
        while True:
            job = self._queue.get()
            try:
                if job is None:
                    return
                job()
            except Exception as exc:
                _log.warning("[Sims4AI] household worker failed: %s", exc)
            finally:
                self._queue.task_done()

    def stop(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._queue.put(None)


_HOUSEHOLD_WORKER = _HouseholdWorker()


def _begin_zone(zone_generation):
    global _ACTIVE_ZONE_GENERATION
    with _HEALTH_LOCK:
        _ACTIVE_ZONE_GENERATION = zone_generation
        del _lifecycle_errors[:]


def _record_lifecycle_error(zone_generation, stage, error):
    detail = {"stage": str(stage), "message": str(error)}
    with _HEALTH_LOCK:
        if _ACTIVE_ZONE_GENERATION != zone_generation:
            return
        _lifecycle_errors.append(detail)
        del _lifecycle_errors[:-8]


def health(zone_generation=None):
    """Return one JSON-safe, generation-fenced operational snapshot for event transport."""
    with _HEALTH_LOCK:
        active_generation = _ACTIVE_ZONE_GENERATION
        requested = active_generation if zone_generation is None else zone_generation
        errors = [dict(item) for item in _lifecycle_errors]
    components = {
        "world_hook": event_hooks.installation_health(),
        "state_bus": game_events.health(requested),
        "heartbeat": heartbeat.health(requested),
    }
    base = {
        "zone_generation": requested,
        "active": requested is not None and requested == active_generation,
        "components": components,
        "errors": errors,
    }
    if requested != active_generation:
        base["errors"].append({
            "stage": "generation_fence",
            "message": "lifecycle health belongs to zone generation %s" % active_generation,
        })
        for component in base["components"].values():
            component["installed"] = False
            component["healthy"] = False
    for error in sim_context.contract_errors():
        if error not in base["errors"]:
            base["errors"].append(error)
    identity = player_id.health()
    base["player_identity"] = identity
    base["healthy"] = bool(
        base["active"]
        and identity.get("healthy")
        and not base["errors"]
        and all(
            component.get("installed") and component.get("healthy")
            for component in base["components"].values()
        )
    )
    return base


def install():
    global _INSTALLED
    if _INSTALLED:
        return True
    try:
        from zone import Zone
    except Exception as e:
        _log.warning("[Sims4AI] lifecycle: cannot import Zone: %s", e)
        return False
    try:
        @_injector.inject_to(Zone, "do_zone_spin_up")
        def _spin_up(original, self, household_id, active_sim_id):
            result = original(self, household_id, active_sim_id)
            try:
                if result:
                    _on_zone_ready()
            except Exception as e:
                _log.warning("[Sims4AI] zone-ready wiring failed: %s", e)
            return result

        @_injector.inject_to(Zone, "on_teardown")
        def _teardown(original, self, client):
            try:
                _on_zone_teardown()
            except Exception as e:
                _log.warning("[Sims4AI] zone teardown wiring failed: %s", e)
            return original(self, client)

        _INSTALLED = True
        return True
    except Exception as e:
        _log.warning("[Sims4AI] lifecycle install failed: %s", e)
        return False


def _on_zone_ready():
    # A second ready without a teardown is a reload edge. Close the previous generation before
    # creating another so callbacks and alarms cannot be duplicated.
    with _HEALTH_LOCK:
        prior_generation = _ACTIVE_ZONE_GENERATION
    if (prior_generation is not None
            and not _on_zone_teardown(zone_generation=prior_generation)):
        _log.warning("[Sims4AI] zone-ready: previous generation did not tear down cleanly")
        return False

    # Identity is half of every operational scope. Resolve it before taking ownership of a game
    # generation so an unreadable identity cannot leave a half-active pump or lifecycle.
    try:
        player_id.get_player_id()
    except player_id.PlayerIdentityError as e:
        event_hooks.set_suppressed(True)
        driven.clear()
        _log.warning("[Sims4AI] zone-ready: player identity is unhealthy: %s", e)
        return False

    if not game_thread.start(dispatch_coordinator.poll_on_sim_thread):
        _log.warning("[Sims4AI] zone-ready: game-thread pump did not start")
        return False
    zone_generation = game_thread.generation()
    if zone_generation is None:
        _log.warning("[Sims4AI] zone-ready: pump started without an active generation")
        game_thread.stop()
        return False
    _begin_zone(zone_generation)
    capture.begin(zone_generation)
    sim_context.reset_contract_health()
    event_hooks.clear_runtime_state()
    dialog_events.clear()
    # Remain suppressed until all component outcomes are captured. The first event therefore carries
    # a complete health snapshot rather than racing installation.
    event_hooks.set_suppressed(True)
    dispatch_coordinator.clear()

    try:
        world_installed = event_hooks.install()
    except Exception as e:
        world_installed = False
        _record_lifecycle_error(zone_generation, "world_hook_install", e)
        _log.warning("[Sims4AI] zone-ready: world hook install raised: %s", e)
    if not world_installed:
        _log.warning("[Sims4AI] zone-ready: world hook is unavailable")

    try:
        state_installed = game_events.install(zone_generation=zone_generation)
    except Exception as e:
        state_installed = False
        _record_lifecycle_error(zone_generation, "state_bus_install", e)
        _log.warning("[Sims4AI] zone-ready: state bus install raised: %s", e)
    if not state_installed:
        _log.warning("[Sims4AI] zone-ready: required state-event bus is unavailable")

    try:
        dialog_installed = dialog_events.install()
    except Exception as e:
        dialog_installed = False
        _record_lifecycle_error(zone_generation, "dialog_capture_install", e)
        _log.warning("[Sims4AI] zone-ready: dialog capture install raised: %s", e)
    if not dialog_installed:
        # Degraded, not fatal: the Sim still lives through interactions and the state bus. What it
        # loses is the choices the GAME opens on its own, which then wait for a human.
        _log.warning("[Sims4AI] zone-ready: dialog capture is unavailable")

    try:
        heartbeat_installed = heartbeat.start(zone_generation=zone_generation)
    except Exception as e:
        heartbeat_installed = False
        _record_lifecycle_error(zone_generation, "heartbeat_install", e)
        _log.warning("[Sims4AI] zone-ready: heartbeat install raised: %s", e)
    if not heartbeat_installed:
        _log.warning("[Sims4AI] zone-ready: heartbeat is unavailable")

    _sync_household(
        zone_generation=zone_generation,
    )  # apply the roster, then give each idle driven Sim one canonical wake
    return True


def _sync_household(zone_generation=None, wake_at=None):
    """Refresh the roster off-thread, then apply it on the originating game generation.

    Network failure delays reconciliation, never the game thread.
    """
    current_generation = game_thread.generation()
    if zone_generation is None:
        zone_generation = current_generation
    if zone_generation is None or current_generation != zone_generation:
        return
    try:
        roster = sim_context.household_roster()
        identity = sim_context.household_identity()
        player = player_id.get_player_id()
        capture_session_id = capture.session_id(zone_generation)
    except Exception as e:
        _log.warning("[Sims4AI] household read failed: %s", e)
        driven.clear()
        return
    # Refuse to publish a degraded read rather than send nulls: an absent roster or an unreadable
    # household is a state to retry, and writing it would overwrite a known household with an empty
    # one. Mirrors the roster guard; household_id/household_name are NOT NULL downstream.
    if not roster or identity is None:
        driven.clear()
        return
    hid, hname = identity

    def _run():
        response = None
        try:
            response = http_client.post_household({
                "capture_session_id": capture_session_id,
                "player_id": player,
                "household_id": hid,
                "household_name": hname,
                "sims": roster,
            })
        except Exception as e:
            _log.warning("[Sims4AI] household sync failed: %s", e)

        def _apply_response():
            try:
                if capture.session_id(zone_generation) != capture_session_id:
                    return
            except capture.CaptureUnavailableError:
                return
            if response is not None:
                try:
                    if response["capture_session_id"] != capture_session_id:
                        raise ValueError("household response changed capture session")
                    driven.replace_from_household_response({
                        "player_id": response["player_id"],
                        "sims": response["sims"],
                    })
                    capture.activate(
                        zone_generation,
                        response["capture_session_id"],
                    )
                    event_hooks.set_suppressed(False)
                except (capture.CaptureUnavailableError, KeyError, TypeError, ValueError) as e:
                    driven.clear()
                    _record_lifecycle_error(zone_generation, "household_response", e)
                    _log.warning("[Sims4AI] invalid household response: %s", e)
                    return
            try:
                event_hooks.emit_all("heartbeat", now=wake_at)
            except Exception as e:
                _record_lifecycle_error(zone_generation, "heartbeat_emit", e)
                _log.warning("[Sims4AI] heartbeat emit failed: %s", e)

        # The worker never calls game-facing enumeration or event emission. It hands the response
        # back to the exact zone generation which initiated it, then emits one canonical wake.
        game_thread.submit(_apply_response, generation=zone_generation)

    if not _HOUSEHOLD_WORKER.submit(_run):
        _record_lifecycle_error(
            zone_generation,
            "household_worker",
            "household worker is closed",
        )


def _on_zone_teardown(zone_generation=None):
    global _ACTIVE_ZONE_GENERATION
    with _HEALTH_LOCK:
        active_generation = _ACTIVE_ZONE_GENERATION
    if active_generation is None:
        return True
    if zone_generation is not None and zone_generation != active_generation:
        _log.warning(
            "[Sims4AI] lifecycle: ignored stale teardown for generation %s; active is %s",
            zone_generation, active_generation,
        )
        return False
    zone_generation = active_generation
    event_hooks.set_suppressed(True)
    capture.clear(zone_generation)
    teardown_ok = True
    try:
        driven.clear()
    except Exception as e:
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "driven_teardown", e)
        _log.warning("[Sims4AI] lifecycle: driven teardown raised: %s", e)
    try:
        heartbeat_ok = heartbeat.stop(zone_generation=zone_generation)
    except Exception as e:
        heartbeat_ok = False
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "heartbeat_teardown", e)
        _log.warning("[Sims4AI] lifecycle: heartbeat teardown raised: %s", e)
    try:
        events_ok = game_events.teardown(zone_generation=zone_generation)
    except Exception as e:
        events_ok = False
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "state_bus_teardown", e)
        _log.warning("[Sims4AI] lifecycle: state bus teardown raised: %s", e)
    try:
        tool_executor.clear_runtime_state()
    except Exception as e:
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "tool_settlement_teardown", e)
        _log.warning("[Sims4AI] lifecycle: tool settlement teardown raised: %s", e)
    try:
        game_thread.stop()
    except Exception as e:
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "game_thread_teardown", e)
        _log.warning("[Sims4AI] lifecycle: game-thread teardown raised: %s", e)
    for stage, cleanup in (
        ("dispatch_coordinator_teardown", lambda: dispatch_coordinator.clear(zone_generation)),
        ("available_actions_teardown", available_actions.clear),
        ("event_hooks_teardown", event_hooks.clear_runtime_state),
        ("context_health_teardown", sim_context.reset_contract_health),
    ):
        try:
            cleanup()
        except Exception as e:
            teardown_ok = False
            _record_lifecycle_error(zone_generation, stage, e)
            _log.warning("[Sims4AI] lifecycle: %s raised: %s", stage, e)
    with _HEALTH_LOCK:
        if _ACTIVE_ZONE_GENERATION == zone_generation:
            _ACTIVE_ZONE_GENERATION = None
    return bool(teardown_ok and heartbeat_ok and events_ok)


def reset_for_test():
    global _INSTALLED, _ACTIVE_ZONE_GENERATION, _HOUSEHOLD_WORKER
    old_worker = _HOUSEHOLD_WORKER
    _HOUSEHOLD_WORKER = _HouseholdWorker()
    old_worker.stop()
    _INSTALLED = False
    capture.reset_for_test()
    dispatch_coordinator.clear()
    sim_context.reset_contract_health()
    with _HEALTH_LOCK:
        _ACTIVE_ZONE_GENERATION = None
        del _lifecycle_errors[:]
