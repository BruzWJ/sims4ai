"""Zone lifecycle fencing: roster application and teardown stay on the active generation."""
import json
import sys
import threading
import types

import pytest
from ai_sim_mod import lifecycle


@pytest.fixture(autouse=True)
def _reset_lifecycle():
    lifecycle.reset_for_test()
    yield


def test_install_binds_the_exact_target_zone_method_signatures(monkeypatch):
    calls = []

    class Zone:
        def do_zone_spin_up(self, household_id, active_sim_id):
            calls.append(("spin", household_id, active_sim_id))
            return True

        def on_teardown(self, client):
            calls.append(("teardown", client))
            return "done"

    zone_module = types.ModuleType("zone")
    zone_module.Zone = Zone
    monkeypatch.setitem(sys.modules, "zone", zone_module)
    monkeypatch.setattr(lifecycle, "_on_zone_ready", lambda: calls.append(("ready",)))
    monkeypatch.setattr(lifecycle, "_on_zone_teardown", lambda: calls.append(("stopped",)))

    assert lifecycle.install() is True
    zone = Zone()
    assert zone.do_zone_spin_up(10, 20) is True
    assert zone.on_teardown("client") == "done"
    assert calls == [
        ("spin", 10, 20),
        ("ready",),
        ("stopped",),
        ("teardown", "client"),
    ]

    with pytest.raises(TypeError):
        zone.do_zone_spin_up(10, 20, "alternate")
    with pytest.raises(TypeError):
        zone.on_teardown("client", "alternate")


def test_household_worker_applies_response_on_originating_game_generation(monkeypatch):
    monkeypatch.setattr(lifecycle.sim_context, "household_roster", lambda: [{"sim_id": "1"}])
    monkeypatch.setattr(lifecycle.sim_context, "household_identity", lambda: ("10", "Goths"))
    monkeypatch.setattr(lifecycle.player_id, "get_player_id", lambda: "player")
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 12)
    capture_session_id = lifecycle.capture.begin(12)

    posted = threading.Event()
    outbound = []
    monkeypatch.setattr(
        lifecycle.http_client,
        "post_household",
        lambda body: (
            outbound.append(body)
            or posted.set()
            or {
                "capture_session_id": capture_session_id,
                "player_id": "player",
                "sims": [{"sim_id": "1", "status": "enabled"}],
            }
        ),
    )
    applied = []
    emitted = []
    monkeypatch.setattr(
        lifecycle.driven, "replace_from_household_response", lambda response: applied.append(response)
    )
    monkeypatch.setattr(
        lifecycle.event_hooks,
        "emit_all",
        lambda etype, payload=None, now=None, urgent=False:
            emitted.append((etype, urgent, now, list(applied))) or 1,
    )
    queued = []
    submitted = threading.Event()

    def submit(job, generation=None):
        queued.append((job, generation, threading.get_ident()))
        submitted.set()
        return True

    monkeypatch.setattr(lifecycle.game_thread, "submit", submit)

    lifecycle._sync_household(wake_at=456.25)
    assert posted.wait(1)
    assert submitted.wait(1)
    assert applied == []
    assert emitted == []
    assert queued[0][1] == 12
    assert outbound == [{
        "capture_session_id": capture_session_id,
        "player_id": "player",
        "household_id": "10",
        "household_name": "Goths",
        "sims": [{"sim_id": "1"}],
    }]
    assert not lifecycle.capture.is_current_session(12, capture_session_id)

    queued[0][0]()  # stand in for the generation-matched game-thread pump
    assert applied == [{
        "player_id": "player",
        "sims": [{"sim_id": "1", "status": "enabled"}],
    }]
    assert emitted == [("heartbeat", False, 456.25, [{
        "player_id": "player",
        "sims": [{"sim_id": "1", "status": "enabled"}],
    }])]
    assert lifecycle.capture.is_current_session(12, capture_session_id)


def test_household_registration_is_fifo_across_capture_sessions(monkeypatch):
    generation = [12]
    monkeypatch.setattr(
        lifecycle.sim_context,
        "household_roster",
        lambda: [{"sim_id": "1"}],
    )
    monkeypatch.setattr(
        lifecycle.sim_context,
        "household_identity",
        lambda: ("10", "Goths"),
    )
    monkeypatch.setattr(lifecycle.player_id, "get_player_id", lambda: "player")
    monkeypatch.setattr(
        lifecycle.game_thread,
        "generation",
        lambda: generation[0],
    )
    first_session = lifecycle.capture.begin(12)
    first_started = threading.Event()
    release_first = threading.Event()
    second_started = threading.Event()
    outbound = []

    def post_household(body):
        outbound.append(body["capture_session_id"])
        if len(outbound) == 1:
            first_started.set()
            assert release_first.wait(1)
        else:
            second_started.set()
        return {
            "capture_session_id": body["capture_session_id"],
            "player_id": "player",
            "sims": [{"sim_id": "1", "status": "enabled"}],
        }

    monkeypatch.setattr(
        lifecycle.http_client,
        "post_household",
        post_household,
    )
    queued = []
    both_submitted = threading.Event()

    def submit(job, generation=None):
        queued.append((job, generation))
        if len(queued) == 2:
            both_submitted.set()
        return True

    monkeypatch.setattr(lifecycle.game_thread, "submit", submit)
    applied = []
    monkeypatch.setattr(
        lifecycle.driven,
        "replace_from_household_response",
        lambda response: applied.append(response),
    )
    monkeypatch.setattr(
        lifecycle.event_hooks,
        "emit_all",
        lambda *_args, **_kwargs: 1,
    )

    lifecycle._sync_household(zone_generation=12)
    assert first_started.wait(1)
    generation[0] = 13
    second_session = lifecycle.capture.begin(13)
    lifecycle._sync_household(zone_generation=13)
    assert not second_started.wait(0.05)

    release_first.set()
    assert second_started.wait(1)
    assert both_submitted.wait(1)
    assert outbound == [first_session, second_session]

    queued[0][0]()
    assert applied == []
    assert not lifecycle.capture.is_current_session(13, second_session)
    queued[1][0]()
    assert len(applied) == 1
    assert lifecycle.capture.is_current_session(13, second_session)


def test_household_response_must_echo_the_exact_capture_session(monkeypatch):
    monkeypatch.setattr(lifecycle.sim_context, "household_roster", lambda: [{"sim_id": "1"}])
    monkeypatch.setattr(lifecycle.sim_context, "household_identity", lambda: ("10", "Goths"))
    monkeypatch.setattr(lifecycle.player_id, "get_player_id", lambda: "player")
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 12)
    capture_session_id = lifecycle.capture.begin(12)
    monkeypatch.setattr(
        lifecycle.http_client,
        "post_household",
        lambda _body: {
            "capture_session_id": "00000000-0000-4000-8000-000000000001",
            "player_id": "player",
            "sims": [{"sim_id": "1", "status": "enabled"}],
        },
    )
    queued = []
    submitted = threading.Event()
    monkeypatch.setattr(
        lifecycle.game_thread,
        "submit",
        lambda job, generation=None: (
            queued.append((job, generation)) or submitted.set() or True
        ),
    )
    applied = []
    emitted = []
    cleared = []
    monkeypatch.setattr(
        lifecycle.driven,
        "replace_from_household_response",
        lambda response: applied.append(response),
    )
    monkeypatch.setattr(lifecycle.driven, "clear", lambda: cleared.append(True))
    monkeypatch.setattr(
        lifecycle.event_hooks,
        "emit_all",
        lambda *_args, **_kwargs: emitted.append(True),
    )

    lifecycle._sync_household(zone_generation=12)
    assert submitted.wait(1)
    queued[0][0]()

    assert queued[0][1] == 12
    assert applied == []
    assert emitted == []
    assert cleared == [True]
    assert not lifecycle.capture.is_current_session(12, capture_session_id)


def test_household_contract_failure_clears_stale_enabled_projection(monkeypatch):
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 12)
    monkeypatch.setattr(lifecycle.sim_context, "household_roster", lambda: None)
    monkeypatch.setattr(lifecycle.sim_context, "household_identity", lambda: None)
    monkeypatch.setattr(lifecycle.player_id, "get_player_id", lambda: "player")
    cleared = []
    monkeypatch.setattr(lifecycle.driven, "clear", lambda: cleared.append(True))
    posted = []
    monkeypatch.setattr(lifecycle.http_client, "post_household", lambda body: posted.append(body))

    lifecycle._sync_household(zone_generation=12)

    assert cleared == [True]
    assert posted == []


def test_household_identity_failure_refuses_to_publish_nulls(monkeypatch):
    """household_id/household_name are NOT NULL: an unreadable household is a state to retry, so even
    with a good roster the sync clears the projection and sends nothing rather than blanking it."""
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 12)
    monkeypatch.setattr(lifecycle.sim_context, "household_roster", lambda: [{"sim_id": "1"}])
    monkeypatch.setattr(lifecycle.sim_context, "household_identity", lambda: None)
    monkeypatch.setattr(lifecycle.player_id, "get_player_id", lambda: "player")
    lifecycle.capture.begin(12)
    cleared = []
    monkeypatch.setattr(lifecycle.driven, "clear", lambda: cleared.append(True))
    posted = []
    monkeypatch.setattr(lifecycle.http_client, "post_household", lambda body: posted.append(body))

    lifecycle._sync_household(zone_generation=12)

    assert cleared == [True]
    assert posted == []


def test_unhealthy_player_identity_keeps_zone_suppressed_and_sends_nothing(monkeypatch):
    suppressed = []
    cleared = []
    outbound = []
    installs = []
    starts = []
    error = lifecycle.player_id.PlayerIdentityError("identity file is unreadable")
    monkeypatch.setattr(
        lifecycle.game_thread, "start", lambda _after_drain: starts.append(True) or True,
    )
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 19)
    monkeypatch.setattr(lifecycle.event_hooks, "clear_runtime_state", lambda: None)
    monkeypatch.setattr(
        lifecycle.event_hooks, "set_suppressed", lambda flag: suppressed.append(flag),
    )
    monkeypatch.setattr(
        lifecycle.event_hooks, "install", lambda: installs.append(True) or True,
    )
    monkeypatch.setattr(
        lifecycle.player_id,
        "get_player_id",
        lambda: (_ for _ in ()).throw(error),
    )
    monkeypatch.setattr(lifecycle.player_id, "health", lambda: {
        "healthy": False,
        "source": None,
        "path": "/unreadable/player_id",
        "error": str(error),
    })
    monkeypatch.setattr(lifecycle.driven, "clear", lambda: cleared.append(True))
    monkeypatch.setattr(
        lifecycle.http_client, "post_household", lambda body: outbound.append(body),
    )
    monkeypatch.setattr(lifecycle.event_hooks, "installation_health", lambda: {
        "installed": False, "healthy": False, "errors": [],
    })
    monkeypatch.setattr(lifecycle.game_events, "health", lambda generation=None: {
        "installed": False, "healthy": False, "errors": [],
    })
    monkeypatch.setattr(lifecycle.heartbeat, "health", lambda generation=None: {
        "installed": False, "healthy": False, "errors": [],
    })
    monkeypatch.setattr(lifecycle.sim_context, "contract_errors", lambda: [])

    assert lifecycle._on_zone_ready() is False
    snapshot = lifecycle.health(19)

    assert suppressed == [True]
    assert cleared == [True]
    assert starts == []
    assert installs == []
    assert outbound == []
    assert snapshot["healthy"] is False
    assert snapshot["active"] is False
    assert snapshot["player_identity"]["error"] == str(error)
    assert snapshot["errors"][0]["stage"] == "generation_fence"


def test_context_contract_failure_marks_lifecycle_unhealthy(monkeypatch):
    lifecycle._begin_zone(15)
    monkeypatch.setattr(lifecycle.event_hooks, "installation_health", lambda: {
        "installed": True, "healthy": True, "errors": [],
    })
    monkeypatch.setattr(lifecycle.game_events, "health", lambda generation=None: {
        "zone_generation": 15, "installed": True, "healthy": True,
        "required_members": [], "registered_members": [], "missing_members": [],
        "counters": {"handled": 0, "emitted": 0, "filtered": 0}, "errors": [],
    })
    monkeypatch.setattr(lifecycle.heartbeat, "health", lambda generation=None: {
        "installed": True, "healthy": True, "errors": [],
    })
    monkeypatch.setattr(lifecycle.sim_context, "contract_errors", lambda: [
        {"stage": "household_roster", "message": "sim_info_gen unavailable"},
    ])

    snapshot = lifecycle.health(15)
    assert snapshot["healthy"] is False
    assert snapshot["errors"] == [
        {"stage": "household_roster", "message": "sim_info_gen unavailable"},
    ]


def test_zone_ready_records_component_health_for_event_transport(monkeypatch):
    suppressed = []
    pump_callbacks = []
    monkeypatch.setattr(
        lifecycle.game_thread,
        "start",
        lambda after_drain: pump_callbacks.append(after_drain) or True,
    )
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 21)
    monkeypatch.setattr(lifecycle.event_hooks, "clear_runtime_state", lambda: None)
    monkeypatch.setattr(
        lifecycle.event_hooks, "set_suppressed", lambda flag: suppressed.append(flag),
    )
    monkeypatch.setattr(lifecycle.event_hooks, "install", lambda: True)
    monkeypatch.setattr(lifecycle.event_hooks, "installation_health", lambda: {
        "installed": True, "healthy": True, "errors": [],
    })
    state = {
        "zone_generation": 21,
        "installed": True,
        "healthy": True,
        "required_members": ["MoodChange"],
        "registered_members": ["MoodChange"],
        "missing_members": [],
        "counters": {"handled": 3, "emitted": 2, "filtered": 1},
        "errors": [],
    }
    monkeypatch.setattr(
        lifecycle.game_events, "install", lambda zone_generation=None: zone_generation == 21,
    )
    monkeypatch.setattr(lifecycle.game_events, "health", lambda generation=None: dict(state))
    monkeypatch.setattr(
        lifecycle.heartbeat, "start", lambda zone_generation=None: zone_generation == 21,
    )
    monkeypatch.setattr(lifecycle.heartbeat, "health", lambda generation=None: {
        "installed": True, "healthy": True, "errors": [],
    })
    synced = []
    monkeypatch.setattr(
        lifecycle,
        "_sync_household",
        lambda zone_generation=None: synced.append(zone_generation),
    )

    assert lifecycle._on_zone_ready() is True
    snapshot = lifecycle.health(21)

    assert suppressed == [True]
    assert pump_callbacks == [lifecycle.dispatch_coordinator.poll_on_sim_thread]
    assert synced == [21]
    assert snapshot["zone_generation"] == 21
    assert snapshot["healthy"] is True
    assert snapshot["components"]["world_hook"]["installed"] is True
    assert snapshot["components"]["state_bus"] == state
    assert snapshot["components"]["heartbeat"]["healthy"] is True
    json.dumps(snapshot)


def test_required_state_bus_failure_is_visible_but_does_not_block_zone(monkeypatch):
    monkeypatch.setattr(lifecycle.game_thread, "start", lambda _after_drain: True)
    monkeypatch.setattr(lifecycle.game_thread, "generation", lambda: 22)
    monkeypatch.setattr(lifecycle.event_hooks, "clear_runtime_state", lambda: None)
    monkeypatch.setattr(lifecycle.event_hooks, "set_suppressed", lambda _flag: None)
    monkeypatch.setattr(lifecycle.event_hooks, "install", lambda: True)
    monkeypatch.setattr(lifecycle.event_hooks, "installation_health", lambda: {
        "installed": True, "healthy": True, "errors": [],
    })
    degraded = {
        "zone_generation": 22,
        "installed": False,
        "healthy": False,
        "required_members": ["MoodChange"],
        "registered_members": [],
        "missing_members": ["MoodChange"],
        "counters": {"handled": 0, "emitted": 0, "filtered": 0},
        "errors": [{"stage": "resolve_member", "member": "MoodChange", "message": "missing"}],
    }
    monkeypatch.setattr(lifecycle.game_events, "install", lambda zone_generation=None: False)
    monkeypatch.setattr(lifecycle.game_events, "health", lambda generation=None: dict(degraded))
    monkeypatch.setattr(lifecycle.heartbeat, "start", lambda zone_generation=None: True)
    monkeypatch.setattr(lifecycle.heartbeat, "health", lambda generation=None: {
        "installed": True, "healthy": True, "errors": [],
    })
    synced = []
    monkeypatch.setattr(
        lifecycle, "_sync_household",
        lambda zone_generation=None: synced.append(zone_generation),
    )

    assert lifecycle._on_zone_ready() is True
    snapshot = lifecycle.health(22)

    assert synced == [22]
    assert snapshot["healthy"] is False
    assert snapshot["components"]["state_bus"]["missing_members"] == ["MoodChange"]
    assert snapshot["components"]["state_bus"]["errors"][0]["stage"] == "resolve_member"
    assert snapshot["errors"] == []


def test_stale_teardown_cannot_stop_a_new_zone(monkeypatch):
    lifecycle._begin_zone(31)
    stopped = []
    monkeypatch.setattr(
        lifecycle.heartbeat, "stop", lambda zone_generation=None: stopped.append("heartbeat"),
    )
    monkeypatch.setattr(
        lifecycle.game_events, "teardown", lambda zone_generation=None: stopped.append("events"),
    )
    monkeypatch.setattr(lifecycle.game_thread, "stop", lambda: stopped.append("pump"))

    assert lifecycle._on_zone_teardown(zone_generation=30) is False
    assert stopped == []
    assert lifecycle.health(31)["active"] is True


def test_zone_teardown_invalidates_workers_and_clears_zone_local_state(monkeypatch):
    calls = []
    lifecycle._begin_zone(12)
    capture_session_id = lifecycle.capture.begin(12)
    lifecycle.capture.activate(12, capture_session_id)
    monkeypatch.setattr(lifecycle.event_hooks, "set_suppressed", lambda flag: calls.append(("suppress", flag)))
    clear_capture = lifecycle.capture.clear
    monkeypatch.setattr(
        lifecycle.capture,
        "clear",
        lambda generation=None: (
            calls.append(("capture", generation))
            or clear_capture(generation)
        ),
    )
    monkeypatch.setattr(
        lifecycle.heartbeat,
        "stop",
        lambda zone_generation=None: calls.append(("heartbeat", zone_generation)) or True,
    )
    monkeypatch.setattr(
        lifecycle.game_events,
        "teardown",
        lambda zone_generation=None: calls.append(("events", zone_generation)) or True,
    )
    monkeypatch.setattr(
        lifecycle.tool_executor,
        "clear_runtime_state",
        lambda: calls.append(("settlements", None)),
    )
    monkeypatch.setattr(lifecycle.game_thread, "stop", lambda: calls.append(("pump", None)))
    monkeypatch.setattr(lifecycle.available_actions, "clear", lambda: calls.append(("actions", None)))
    monkeypatch.setattr(lifecycle.event_hooks, "clear_runtime_state", lambda: calls.append(("pace", None)))
    monkeypatch.setattr(lifecycle.driven, "clear", lambda: calls.append(("driven", None)))

    lifecycle._on_zone_teardown()

    assert calls == [
        ("suppress", True), ("capture", 12), ("driven", None),
        ("heartbeat", 12), ("events", 12),
        ("settlements", None), ("pump", None), ("actions", None), ("pace", None),
    ]
    assert not lifecycle.capture.is_current_session(12, capture_session_id)
