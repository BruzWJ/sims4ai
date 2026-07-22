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
import threading

from . import (
    available_actions,
    dispatch_coordinator,
    driven,
    event_hooks,
    game_events,
    game_thread,
    heartbeat,
    http_client,
    player_id,
    sim_context,
)
from . import injector as _injector

_log = logging.getLogger("sims4ai.lifecycle")

_INSTALLED = False
_HEALTH_LOCK = threading.Lock()
_ACTIVE_ZONE_GENERATION = None
_zone_health = {
    "zone_generation": None,
    "active": False,
    "components": {
        "world_hook": {"installed": False, "healthy": False, "errors": []},
        "state_bus": {"installed": False, "healthy": False, "errors": []},
        "heartbeat": {"installed": False, "healthy": False, "errors": []},
    },
    "errors": [],
}


def _component(installed=False, healthy=False, errors=None):
    return {
        "installed": bool(installed),
        "healthy": bool(healthy),
        "errors": [str(error) for error in (errors or [])][-8:],
    }


def _begin_zone(zone_generation):
    global _ACTIVE_ZONE_GENERATION, _zone_health
    with _HEALTH_LOCK:
        _ACTIVE_ZONE_GENERATION = zone_generation
        _zone_health = {
            "zone_generation": zone_generation,
            "active": True,
            "components": {
                "world_hook": _component(),
                "state_bus": _component(),
                "heartbeat": _component(),
            },
            "errors": [],
        }


def _record_component(zone_generation, name, snapshot):
    with _HEALTH_LOCK:
        if _ACTIVE_ZONE_GENERATION != zone_generation:
            return
        _zone_health["components"][name] = {
            key: value for key, value in snapshot.items()
        }


def _record_lifecycle_error(zone_generation, stage, error):
    detail = {"stage": str(stage), "message": str(error)}
    with _HEALTH_LOCK:
        if _ACTIVE_ZONE_GENERATION != zone_generation:
            return
        _zone_health["errors"].append(detail)
        del _zone_health["errors"][:-8]


def health(zone_generation=None):
    """Return one JSON-safe, generation-fenced operational snapshot for event transport."""
    with _HEALTH_LOCK:
        active_generation = _ACTIVE_ZONE_GENERATION
        requested = active_generation if zone_generation is None else zone_generation
        base = {
            "zone_generation": requested,
            "active": bool(_zone_health["active"] and requested == active_generation),
            "components": {
                name: {
                    key: ([dict(item) if isinstance(item, dict) else item for item in value]
                          if isinstance(value, list) else value)
                    for key, value in component.items()
                }
                for name, component in _zone_health["components"].items()
            },
            "errors": [dict(item) for item in _zone_health["errors"]],
        }
    if requested != active_generation:
        base["active"] = False
        base["errors"].append({
            "stage": "generation_fence",
            "message": "lifecycle health belongs to zone generation %s" % active_generation,
        })
        for component in base["components"].values():
            component["installed"] = False
            component["healthy"] = False
    else:
        # Runtime handler/counter state changes after installation, so merge all component-owned
        # health at read time. The state bus itself rejects a mismatched generation.
        base["components"]["world_hook"] = event_hooks.installation_health()
        base["components"]["state_bus"] = game_events.health(requested)
        base["components"]["heartbeat"] = heartbeat.health(requested)
    for error in sim_context.contract_errors():
        if error not in base["errors"]:
            base["errors"].append(error)
    identity = player_id.health()
    base["player_identity"] = identity
    if identity.get("error") and not any(
            error.get("stage") == "player_identity" for error in base["errors"]):
        base["errors"].append({
            "stage": "player_identity",
            "message": identity.get("error") or "player identity is not initialized",
        })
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
    if prior_generation is not None:
        _on_zone_teardown(zone_generation=prior_generation)

    if not game_thread.start():  # arm the sim-thread drain pump (needs TimeService up)
        _log.warning("[Sims4AI] zone-ready: game-thread pump did not start")
        return False
    zone_generation = game_thread.generation()
    if zone_generation is None:
        _log.warning("[Sims4AI] zone-ready: pump started without an active generation")
        return False
    _begin_zone(zone_generation)
    sim_context.reset_contract_health()
    event_hooks.clear_runtime_state()
    # Remain suppressed until all component outcomes are captured. The first event therefore carries
    # a complete health snapshot rather than racing installation.
    event_hooks.set_suppressed(True)
    dispatch_coordinator.clear()

    # Identity is half of every operational scope. An in-memory fallback would silently fork
    # every Sim's life on the next game process, so validate it before any hook can emit.
    try:
        player_id.get_player_id()
    except player_id.PlayerIdentityError as e:
        _record_lifecycle_error(zone_generation, "player_identity", e)
        driven.clear()
        _log.warning("[Sims4AI] zone-ready: player identity is unhealthy: %s", e)
        return False

    try:
        world_installed = event_hooks.install()
        world_health = event_hooks.installation_health()
    except Exception as e:
        world_installed = False
        world_health = _component(errors=[e])
        _log.warning("[Sims4AI] zone-ready: world hook install raised: %s", e)
    _record_component(zone_generation, "world_hook", world_health)
    if not world_installed:
        _record_lifecycle_error(zone_generation, "world_hook_install", world_health["errors"])
        _log.warning("[Sims4AI] zone-ready: world hook is unavailable")

    try:
        state_installed = game_events.install(zone_generation=zone_generation)
        state_health = game_events.health(zone_generation)
    except Exception as e:
        state_installed = False
        state_health = _component(errors=[e])
        state_health.update({
            "zone_generation": zone_generation,
            "required_members": list(game_events.SALIENCE_EVENTS),
            "registered_members": [],
            "missing_members": list(game_events.SALIENCE_EVENTS),
            "counters": {"handled": 0, "emitted": 0, "filtered": 0},
        })
        _log.warning("[Sims4AI] zone-ready: state bus install raised: %s", e)
    _record_component(zone_generation, "state_bus", state_health)
    if not state_installed:
        _record_lifecycle_error(zone_generation, "state_bus_install", state_health["errors"])
        _log.warning("[Sims4AI] zone-ready: required state-event bus is unavailable")

    try:
        heartbeat_installed = heartbeat.start(zone_generation=zone_generation)
        heartbeat_health = heartbeat.health(zone_generation)
    except Exception as e:
        heartbeat_installed = False
        heartbeat_health = _component(errors=[e])
        _log.warning("[Sims4AI] zone-ready: heartbeat install raised: %s", e)
    _record_component(zone_generation, "heartbeat", heartbeat_health)
    if not heartbeat_installed:
        _record_lifecycle_error(zone_generation, "heartbeat_install", heartbeat_health["errors"])
        _log.warning("[Sims4AI] zone-ready: heartbeat is unavailable")

    event_hooks.set_suppressed(False)
    _sync_household(
        wake_initial=True, zone_generation=zone_generation,
    )  # register the roster and give each idle driven Sim one canonical wake
    return True


def _sync_household(wake_initial=False, zone_generation=None):
    """Tell the server who lives here, so a human can enable them in the control plane.

    Zone load is the right moment: the household is fully loaded, and it is the only point that
    reliably follows moving in, ageing up, a birth, or a Sim joining the family. Registration is an
    idempotent upsert, so re-syncing on every load costs one indexed write per Sim and keeps a
    roster that drifted back in step.

    Runs on a background thread — it makes a network call, and the zone-spin-up path is the game's,
    not ours. A server that is down must delay the roster, never the load screen.
    """
    current_generation = game_thread.generation()
    if zone_generation is None:
        zone_generation = current_generation
    if zone_generation is None or current_generation != zone_generation:
        return
    try:
        roster = sim_context.household_roster()
        hid, hname = sim_context.household_identity()
        player = player_id.get_player_id()
    except Exception as e:
        _log.warning("[Sims4AI] household read failed: %s", e)
        driven.clear()
        return
    if roster is None:
        driven.clear()
        return
    if not roster:
        driven.clear()
        return

    def _run():
        try:
            response = http_client.post_household({
                "player_id": player,
                "household_id": hid,
                "household_name": hname,
                "sims": roster,
            })
            def _apply_response():
                driven.replace_from_household_response(response)
                # The loop has exactly three sources. Initial roster liveness uses the same
                # ordinary heartbeat as its periodic backstop, preserving the busy and tempo gates.
                if wake_initial:
                    event_hooks.emit_all("heartbeat")

            # The worker never calls game-facing enumeration or event emission. It hands the
            # response back to the exact zone generation which initiated it.
            game_thread.submit(_apply_response, generation=zone_generation)
        except Exception as e:
            _log.warning("[Sims4AI] household sync failed: %s", e)

    t = threading.Thread(target=_run)
    t.daemon = True
    t.start()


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
    teardown_ok = True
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
        game_thread.stop()
    except Exception as e:
        teardown_ok = False
        _record_lifecycle_error(zone_generation, "game_thread_teardown", e)
        _log.warning("[Sims4AI] lifecycle: game-thread teardown raised: %s", e)
    for stage, cleanup in (
        ("dispatch_coordinator_teardown", lambda: dispatch_coordinator.clear(zone_generation)),
        ("available_actions_teardown", available_actions.clear),
        ("event_hooks_teardown", event_hooks.clear_runtime_state),
        ("driven_teardown", driven.clear),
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
            _zone_health["active"] = False
            _zone_health["components"]["world_hook"]["installed"] = False
            _zone_health["components"]["world_hook"]["healthy"] = False
            _zone_health["components"]["state_bus"] = game_events.health(zone_generation)
            _zone_health["components"]["heartbeat"] = heartbeat.health(zone_generation)
            _ACTIVE_ZONE_GENERATION = None
    return bool(teardown_ok and heartbeat_ok and events_ok)


def reset_for_test():
    global _INSTALLED, _ACTIVE_ZONE_GENERATION, _zone_health
    _INSTALLED = False
    dispatch_coordinator.reset_for_test()
    sim_context.reset_contract_health()
    with _HEALTH_LOCK:
        _ACTIVE_ZONE_GENERATION = None
        _zone_health = {
            "zone_generation": None,
            "active": False,
            "components": {
                "world_hook": _component(),
                "state_bus": _component(),
                "heartbeat": _component(),
            },
            "errors": [],
        }
